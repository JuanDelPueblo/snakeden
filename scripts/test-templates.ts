// Installs the apps of the catalog for real, one after the other: `bun scripts/test-templates.ts [ids...]`.
// Each one gets test answers, goes through the plan of the den and the engine of the agent, and is asked for
// its page through Traefik. It writes something, then it stops, starts again and has to know it still.
// Needs root, sops and Docker with Compose. DOCKER_SOCKET names another socket. Removes
// everything that it made, and the images that weren't there before.
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHmac } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { request as requestSecurely } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keyFileIn, newAgeKey, saveAgeKey } from "../src/agent/age-key.ts";
import { createAppEngine } from "../src/agent/apps/engine.ts";
import { layoutOf } from "../src/agent/apps/layout.ts";
import { machine, TestRepo } from "../src/agent/apps/test-machine.ts";
import { markOf } from "../src/agent/apps/leftovers.ts";
import { connectDocker } from "../src/agent/docker/docker.ts";
import { HomeDns } from "../src/agent/home-dns.ts";
import { run } from "../src/agent/run.ts";
import { accessOf, withAccess } from "../src/config/access.ts";
import { readRepo } from "../src/config/check-repo.ts";
import { accessContext } from "../src/config/services.ts";
import { catalog } from "../src/features/apps/install/catalog.ts";
import { finalValue } from "../src/features/apps/install/install.ts";
import {
  checkFinished,
  planInstall,
} from "../src/features/apps/install/plan.ts";
import type { Template } from "../src/features/apps/install/template.ts";

/** Sends a request the way a browser would. */
type Ask = (path: string, init?: RequestInit) => Promise<Response>;
type Place = {
  /** The folder with its data. */
  data: string;
  /** Leads to the app without Traefik. */
  address: () => string;
};
type Trial = {
  /** The main page. */
  page: string;
  /** Returns what `check` needs to find it again. */
  write: (ask: Ask, app: Place) => Promise<string>;
  /** Returns the same text as `write` when the app still knows it. */
  check: (ask: Ask, app: Place) => Promise<string>;
  /** What it does for the other apps of its machine. */
  serve?: (ask: Ask, app: Place) => Promise<void>;
};

const socket = process.env.DOCKER_SOCKET ?? "/var/run/docker.sock";
const traefik = "dentest-tpl-traefik";
const traefikImage = "traefik:v3.8.3";
const traefikPort = 14_443;
const pool = "dentest-templates";
// These characters mean something to Compose, YAML and shells.
const password = `Test $HOME #1: "it's"`;
const mail = "test@example.com";
/** This computer in the network of the apps. Nobody else reaches it, and it looks like one at home. */
const lanAddress = "172.30.255.1";

const json = (body: unknown, headers: Record<string, string> = {}) => ({
  method: "POST",
  headers: { "Content-Type": "application/json", ...headers },
  body: JSON.stringify(body),
});
const basic = { Authorization: `Basic ${btoa(`admin:${password}`)}` };

const jellyfinLogin = async (ask: Ask) => {
  const client =
    'MediaBrowser Client="test", Device="test", DeviceId="test", Version="1"';
  const reply = await ask(
    "/Users/AuthenticateByName",
    json({ Username: "test", Pw: password }, { Authorization: client }),
  );
  return ((await reply.json()) as { User: { Name: string } }).User.Name;
};
const mealieLogin = async (ask: Ask) => {
  const reply = await ask("/api/auth/token", {
    method: "POST",
    body: new URLSearchParams({
      username: "changeme@example.com",
      password: "MyPassword",
    }),
  });
  const { access_token } = (await reply.json()) as { access_token: string };
  return { Authorization: `Bearer ${access_token}` };
};
const stirlingLogin = async (ask: Ask) => {
  const login = (secret: string) =>
    ask(
      "/api/v1/auth/login",
      json({ username: "admin", password: secret }),
    ).then((reply) => reply.json() as Promise<{ user: { username: string } }>);
  // The password that everybody can read in its documentation.
  const isOpen = await login("stirling").then(
    () => true,
    () => false,
  );
  if (isOpen) throw new Error("Strangers can log in.");
  return (await login(password)).user.username;
};
const piholeLogin = async (ask: Ask) => {
  const reply = await ask("/api/auth", json({ password }));
  const { session } = (await reply.json()) as { session: { valid: boolean } };
  return String(session.valid);
};
const hashOf = (file: string) =>
  new Bun.CryptoHasher("sha256").update(readFileSync(file)).digest("hex");
const keyOf = (data: string) => hashOf(join(data, "data/rsa_key.pem"));

const autheliaLogin = async (ask: Ask) => {
  const reply = await ask(
    "/api/firstfactor",
    json({ username: "sam", password }),
  );
  const cookie = reply.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("Authelia has let nobody in.");
  return cookie;
};
/** A code of an app for one-time passwords. */
function totp(secret: string): string {
  const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = [...secret]
    .map((one) => letters.indexOf(one).toString(2).padStart(5, "0"))
    .join("");
  const key = Buffer.from(
    (bits.match(/.{8}/g) ?? []).map((one) => parseInt(one, 2)),
  );
  const time = Buffer.alloc(8);
  time.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));
  const hash = createHmac("sha1", key).update(time).digest();
  const at = hash.at(-1)! & 15;
  const number = (hash.readUInt32BE(at) & 0x7fffffff) % 1_000_000;
  return String(number).padStart(6, "0");
}

const isRefused = (work: Promise<unknown>) =>
  work.then(
    () => false,
    () => true,
  );

/** Adds a second factor as the guide says, and tries to get past it with the password and the log. */
async function addSecondFactor(ask: Ask) {
  const id = "authelia";
  const files = Object.fromEntries(
    readdirSync(join(repo.folder, machine, id)).map((name) => [
      name,
      readFileSync(join(repo.folder, machine, id, name), "utf8"),
    ]),
  );
  files["configuration.yml"] = files["configuration.yml"]!.replace(
    "policy: one_factor",
    "policy: two_factor",
  );
  await engine.deploy(id, repo.save(id, files));

  const inSession = async () => {
    let Cookie = await autheliaLogin(ask);
    return async (path: string, method = "GET", body?: unknown) => {
      const reply = await ask(path, {
        ...{ method, headers: { Cookie, "Content-Type": "application/json" } },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      // Some steps give the session a new name.
      Cookie = reply.headers.get("set-cookie")?.split(";")[0] ?? Cookie;
      return (await reply.json()) as { data: Record<string, string> };
    };
  };
  const codes = async () =>
    (await engine.logs(id, { lines: 1000 })).flatMap(({ service, text }) =>
      service === "codes" && /^[A-Z0-9]{8}$/.test(text.trim())
        ? [text.trim()]
        : [],
    );
  const askForCode = async () => {
    const session = await inSession();
    const before = await codes();
    await session("/api/user/session/elevation", "POST");
    for (let i = 0; i < 20; i++) {
      await Bun.sleep(250);
      const now = await codes();
      if (now.length > before.length) return { session, code: now.at(-1)! };
    }
    throw new Error("A code isn't in the log.");
  };
  // Authelia gives out three codes within five minutes, and each of them has to be in the log.
  await askForCode();
  const { session: owner, code } = await askForCode();
  await owner("/api/user/info", "POST");
  await owner("/api/user/session/elevation", "PUT", { otc: code });
  const { data } = await owner("/api/secondfactor/totp/register", "PUT", {
    ...{ algorithm: "SHA1", length: 6, period: 30 },
  });
  await owner("/api/secondfactor/totp/register", "POST", {
    token: totp(data.base32_secret!),
  });
  const { data: info } = await owner("/api/user/info");
  if (!info.has_totp) throw new Error("There is no second factor.");

  const { session: stranger, code: stolen } = await askForCode();
  await stranger("/api/user/session/elevation", "PUT", { otc: stolen });
  const isSafe =
    (await isRefused(stranger("/api/secondfactor/totp", "DELETE"))) &&
    (await owner("/api/user/info")).data.has_totp;
  if (!isSafe) throw new Error("The password and the log are enough.");
  console.log("  a second factor stays, also when somebody reads the codes");
}

/** Somebody else types wrong passwords for the same user, from another address. */
async function lockOnlyStrangers(ask: Ask) {
  const format = "{{.NetworkSettings.Networks.proxy.IPAddress}}";
  const at = docker("inspect", "--format", format, `${traefik}-traefik-1`);
  const host = "authelia.example.com";
  const guess = (secret: string) =>
    `wget -q -O - --no-check-certificate --header "Content-Type: application/json" --post-data '${JSON.stringify({ username: "sam", password: secret }).replaceAll("'", `'\\''`)}' https://${host}/api/firstfactor && echo in`;
  const wrong = Array.from({ length: 6 }, () => `${guess("wrong")};`).join(" ");
  const said = docker(
    ...["run", "--rm", "--network", "proxy", "--add-host", `${host}:${at}`],
    ...["--entrypoint", "sh", "authelia/authelia:4.39.28", "-c"],
    `${guess(password)}; ${wrong} ${guess(password)}; true`,
  );
  // Only the first one, before the wrong ones, gets in.
  const times = said.split("\n").filter((line) => line.endsWith("in")).length;
  if (times !== 1) throw new Error(`Got in ${times} times: ${said}`);
  await autheliaLogin(ask);
  console.log("  wrong passwords lock out only the address they come from");
}

/** Puts the login in front of an app that has none, in the way in which its settings do it. */
async function openBehindLogin(ask: Ask) {
  const id = "whoami";
  const read = readRepo(repoFiles()).machines[0]!;
  const context = accessContext(read, id);
  const open = `http:
  routers:
    whoami: { rule: "Host(\`whoami.example.com\`)", service: whoami }
  services:
    whoami: { loadBalancer: { servers: [{ url: "http://whoami:80" }] } }
`;
  const closed = withAccess(open, "login", context);
  if (!closed || accessOf(closed, context) !== "login") {
    throw new Error("The settings can't put a login in front of the app.");
  }
  const files = {
    "compose.yaml": `services:
  whoami:
    image: traefik/whoami:v1.11.0
    restart: unless-stopped
    networks: [proxy]
networks: { proxy: { external: true } }
`,
    "traefik.yaml": closed,
  };
  const app = askHost("whoami.example.com");
  const visit = (path: string, headers = {}) =>
    app(path, { headers: { Accept: "text/html", ...headers } });
  try {
    await engine.deploy(id, repo.save(id, files));
    const { status, headers } = await visit("/page");
    const place = headers.get("location") ?? "";
    const isSent = place.startsWith("https://authelia.example.com/?rd=");
    if (status !== 302 || !isSent) {
      throw new Error(`Without a login: ${status} to ${place}`);
    }
    const cookie = await autheliaLogin(ask);
    const text = await (await visit("/page", { Cookie: cookie })).text();
    if (!text.includes("Remote-User: sam")) {
      throw new Error(`After the login: ${text}`);
    }
    console.log("  a browser without a login is sent away, and then gets in");

    // A person can leave a part open by hand, for the apps on a phone.
    const byHand = closed.replace(
      "  services:",
      `    api: { rule: "Host(\`whoami.example.com\`) && PathPrefix(\`/api\`)", service: whoami }\n  services:`,
    );
    if (accessOf(byHand, context) !== "by-hand") {
      throw new Error("The settings don't see that something is set by hand.");
    }
    await engine.deploy(
      id,
      repo.save(id, { ...files, "traefik.yaml": byHand }),
    );
    await visit("/api");
    const still = await visit("/page");
    if (still.status !== 302) throw new Error("The login is gone.");
    console.log("  a part of it can stay open");
  } finally {
    await engine.remove(id, { keepData: false }).catch(() => {});
    repo.write(`${machine}/${id}`, undefined);
    repo.commit();
  }
}

/** Gives Pi-hole the names of apps as the agent does, and asks it the way a phone would. */
async function keepNames(data: string) {
  const lookUp = async (name: string) => {
    const resolver = new Resolver({ timeout: 2_000, tries: 2 });
    resolver.setServers([lanAddress]);
    const none = (error: { code?: string }) => [error.code ?? "?"];
    const v4 = await resolver.resolve4(name).catch(none);
    const v6 = await resolver.resolve6(name).catch(none);
    return `${v4.join()} ${v6.join()}`;
  };
  const dns = new HomeDns({
    ...{ run, root, machine, patienceMs: 0, changed() {} },
    docker: connectDocker({
      ...{ run, socket, home: join(folder, "home") },
      ...{ emptyFolder: layoutOf(root).empty, mark: markOf(root) },
      builderFolder: join(layoutOf(root).builds, "builder"),
    }),
  });
  const expectSoon = async (name: string, wanted: string) => {
    let found = "";
    for (let i = 0; i < 40; i++) {
      await dns.look();
      found = await lookUp(name);
      if (found === wanted) return;
      await Bun.sleep(500);
    }
    throw new Error(`${name} is ${found} and not ${wanted}`);
  };
  const add = (id: string, host?: string) => {
    const traefik = `http:
  routers:
    ${id}: { rule: "Host(\`${host}\`)", service: ${id} }
  services:
    ${id}: { loadBalancer: { servers: [{ url: "http://192.0.2.1" }] } }
`;
    const compose = "services: { web: { image: notes:1.0.0 } }\n";
    repo.save(id, {
      "compose.yaml": host && compose,
      "traefik.yaml": host && traefik,
    });
  };
  // Somebody has written this one in Pi-hole itself.
  const own = join(data, "data/hosts/by-hand.list");
  writeFileSync(own, "192.0.2.77 printer.example.com\n");
  try {
    add("films", "films.example.com");
    // The names of the machine itself lead to where it is at home.
    await engine.check();
    await expectSoon("films.example.com", `${lanAddress} ENODATA`);
    add("films", "movies.example.com");
    await engine.check();
    await expectSoon("movies.example.com", `${lanAddress} ENODATA`);
    if ((await lookUp("films.example.com")).startsWith(lanAddress)) {
      throw new Error("Pi-hole still knows the old name.");
    }
    // An app at the top of a domain leaves everything else below it alone.
    add("site", "example.com");
    await engine.check();
    await expectSoon("example.com", `${lanAddress} ENODATA`);
    await expectSoon("movies.example.com", `${lanAddress} ENODATA`);
    const other = await lookUp("www.example.com");
    if (/^E/.test(other) || other.startsWith(lanAddress)) {
      throw new Error(`www.example.com is ${other}`);
    }
    add("site");
    await engine.check();
    if (dns.state()?.missing.length !== 0) throw new Error("Names are missing");
    await dns.pause(true);
    const paused = dns.state()!;
    if (paused.blocks !== false || !paused.pausedUntil) {
      throw new Error(`Paused: ${JSON.stringify(paused)}`);
    }
    await dns.pause(false);
    if (dns.state()!.blocks !== true) throw new Error("It doesn't block.");
    add("films");
    await engine.check();
    await dns.look();
    await Bun.sleep(1000);
    // Whoever answers for other names has no part in this one.
    const printer = await lookUp("printer.example.com");
    if (!printer.startsWith("192.0.2.77 ")) {
      throw new Error(`The entry of a person is gone: ${printer}`);
    }
    if ((await lookUp("movies.example.com")).startsWith(lanAddress)) {
      throw new Error("Pi-hole still knows an app that is gone.");
    }
    console.log("  names of apps come and go, and blocking can be paused");
  } finally {
    repo.write(`${machine}/films`, undefined);
    repo.write(`${machine}/site`, undefined);
    repo.commit();
  }
}

const trials: Record<string, Trial> = {
  authelia: {
    page: "/",
    // Nobody can log in when it has lost its user.
    write: async (ask) => (await autheliaLogin(ask)) && "sam",
    check: async (ask) => (await autheliaLogin(ask)) && "sam",
    async serve(ask) {
      await openBehindLogin(ask);
      await lockOnlyStrangers(ask);
      await addSecondFactor(ask);
    },
  },
  pihole: {
    page: "/admin/login",
    write: async (ask) => await piholeLogin(ask),
    check: async (ask) => await piholeLogin(ask),
    serve: (_, { data }) => keepNames(data),
  },
  audiobookshelf: {
    page: "/",
    async write(ask) {
      await ask("/init", json({ newRoot: { username: "test", password } }));
      return "test";
    },
    async check(ask) {
      const reply = await ask("/login", json({ username: "test", password }));
      return ((await reply.json()) as { user: { username: string } }).user
        .username;
    },
  },
  immich: {
    page: "/",
    async write(ask) {
      await ask(
        "/api/auth/admin-sign-up",
        json({ email: mail, password, name: "Test" }),
      );
      return mail;
    },
    async check(ask) {
      const reply = await ask(
        "/api/auth/login",
        json({ email: mail, password }),
      );
      return ((await reply.json()) as { userEmail: string }).userEmail;
    },
  },
  jellyfin: {
    page: "/web/",
    async write(ask) {
      await ask("/Startup/User");
      await ask("/Startup/User", json({ Name: "test", Password: password }));
      await ask("/Startup/Complete", { method: "POST" });
      return "test";
    },
    check: jellyfinLogin,
  },
  mealie: {
    page: "/",
    async write(ask) {
      const headers = await mealieLogin(ask);
      const reply = await ask(
        "/api/recipes",
        json({ name: "Test soup" }, headers),
      );
      return (await reply.json()) as string;
    },
    async check(ask) {
      const headers = await mealieLogin(ask);
      const reply = await ask("/api/recipes/test-soup", { headers });
      return ((await reply.json()) as { slug: string }).slug;
    },
  },
  miniflux: {
    page: "/",
    async write(ask) {
      await ask("/v1/categories", json({ title: "Test" }, basic));
      return "Test";
    },
    async check(ask) {
      const reply = await ask("/v1/categories", { headers: basic });
      const all = (await reply.json()) as { title: string }[];
      return all.find(({ title }) => title === "Test")?.title ?? "nothing";
    },
  },
  "paperless-ngx": {
    page: "/accounts/login/",
    async write(ask) {
      await ask("/api/tags/", json({ name: "Test" }, basic));
      return "Test";
    },
    async check(ask) {
      const reply = await ask("/api/tags/", { headers: basic });
      const { results } = (await reply.json()) as {
        results: { name: string }[];
      };
      return results[0]?.name ?? "nothing";
    },
  },
  "uptime-kuma": {
    page: "/dashboard",
    async write(_, { address }) {
      await kuma(address(), "setup", "test", "Test-password-1");
      return "false";
    },
    // It asks for a new account only when it has forgotten the first one.
    check: async (_, { address }) => String(await kuma(address(), "needSetup")),
  },
  vaultwarden: {
    page: "/",
    // An account needs the cryptography of its apps. This key signs every login.
    write: async (_, { data }) => keyOf(data),
    check: async (_, { data }) => keyOf(data),
  },
  navidrome: {
    page: "/app/",
    async write(ask) {
      await ask("/auth/createAdmin", json({ username: "test", password }));
      return "test";
    },
    async check(ask) {
      const reply = await ask(
        "/auth/login",
        json({ username: "test", password }),
      );
      return ((await reply.json()) as { username: string }).username;
    },
  },
  "actual-budget": {
    page: "/",
    async write(ask) {
      await ask("/account/bootstrap", json({ password }));
      return "true";
    },
    async check(ask) {
      const reply = await ask("/account/needs-bootstrap");
      const { data } = (await reply.json()) as {
        data: { bootstrapped: boolean };
      };
      return String(data.bootstrapped);
    },
  },
  "stirling-pdf": {
    page: "/",
    write: stirlingLogin,
    check: stirlingLogin,
  },
};

/** Uptime Kuma has no HTTP API, so this speaks as much of Socket.IO as one question needs. */
function kuma(address: string, ...message: string[]): Promise<unknown> {
  const { promise, resolve, reject } = Promise.withResolvers<unknown>();
  const socket = new WebSocket(
    `ws://${address}/socket.io/?EIO=4&transport=websocket`,
  );
  const timer = setTimeout(() => reject(new Error("No answer")), 20_000);
  socket.onerror = () => reject(new Error("The connection failed"));
  socket.onmessage = ({ data }) => {
    const text = String(data);
    if (text.startsWith("0")) socket.send("40");
    else if (text.startsWith("40")) {
      // It loses what arrives before it is ready to listen, and doesn't say when it is.
      setTimeout(() => socket.send(`420${JSON.stringify(message)}`), 2000);
    } else if (text === "2") socket.send("3");
    else if (text.startsWith("430")) {
      const [answer] = JSON.parse(text.slice(3)) as [unknown];
      const problem = (answer as { ok?: boolean; msg?: string })?.ok === false;
      if (problem) reject(new Error(JSON.stringify(answer)));
      else resolve(answer);
    }
  };
  return promise.finally(() => {
    clearTimeout(timer);
    socket.close();
  });
}

function must(...command: string[]): string {
  const { exitCode, stdout, stderr } = Bun.spawnSync(command, {
    env: { ...process.env, DOCKER_HOST: `unix://${socket}` },
  });
  if (exitCode !== 0) {
    throw new Error(`${command.join(" ")}: ${stderr.toString()}`);
  }
  return stdout.toString().trim();
}
const docker = (...command: string[]) => must("docker", ...command);

/** Asks Traefik for a page of a host. */
const askHost =
  (host: string): Ask =>
  async (path, init = {}) => {
    const { promise, resolve, reject } = Promise.withResolvers<Response>();
    const body = init.body === undefined ? "" : String(init.body as string);
    const isForm = init.body instanceof URLSearchParams;
    const request = requestSecurely(
      {
        ...{ host: "127.0.0.1", port: traefikPort, path, agent: false },
        ...{ servername: host, rejectUnauthorized: false, timeout: 30_000 },
        method: init.method ?? "GET",
        headers: {
          host,
          "Content-Length": String(Buffer.byteLength(body)),
          ...(isForm && {
            "Content-Type": "application/x-www-form-urlencoded",
          }),
          ...(init.headers as Record<string, string>),
        },
      },
      (response) => {
        const parts: Buffer[] = [];
        response.on("data", (part: Buffer) => parts.push(part));
        response.on("end", () => {
          const { statusCode: status = 0, headers } = response;
          const text = Buffer.concat(parts).toString();
          if (status >= 400) {
            return reject(new Error(`${path} answered ${status}: ${text}`));
          }
          const { location } = headers;
          resolve(
            new Response(status === 204 ? null : text, {
              status,
              headers: {
                ...(location && { location }),
                ...(headers["set-cookie"] && {
                  "set-cookie": headers["set-cookie"].join(", "),
                }),
              },
            }),
          );
        });
      },
    );
    request.on("error", reject);
    request.on("timeout", () => request.destroy(new Error("No answer")));
    request.end(body);
    return await promise;
  };

const folder = mkdtempSync(join(tmpdir(), "templates-"));
const root = join(folder, "snakeden");
const media = `/mnt/${pool}`;
const keyFile = keyFileIn(folder);
const key = newAgeKey();
saveAgeKey(folder, key);
const recipient = key.publicKey;
const repo = new TestRepo(join(folder, "config"));
repo.write(
  ".sops.yaml",
  `creation_rules:\n  - path_regex: ^${machine}/\n    age: ${recipient}\n`,
);
repo.write(
  `${machine}/machine.toml`,
  `pools = ["${pool}"]\n[network]\naddress = "${lanAddress}/24"\ngateway = "172.30.255.254"\ndns = ["192.0.2.1"]\n`,
);
/** Everything in it that is text. */
const repoFiles = () =>
  new Map(
    readdirSync(repo.folder, { recursive: true, encoding: "utf8" })
      .filter((path) => /^[^.].*\.(yaml|toml)$/.test(path))
      .map((path) => [path, readFileSync(join(repo.folder, path), "utf8")]),
  );
const engine = createAppEngine({
  ...{ machine, repo: { url: repo.folder }, keyFile },
  ...{ root, socket, home: join(folder, "home") },
  traefik: { host: "127.0.0.1", port: traefikPort },
  firewall: { allow: async () => {} },
  isMounted: () => true,
});

const traefikFiles = {
  "compose.yaml": `services:
  traefik:
    image: ${traefikImage}
    restart: unless-stopped
    command:
      - --entrypoints.websecure.address=:443
      - --entrypoints.websecure.http.tls=true
      - --providers.file.directory=/apps
    ports: ["127.0.0.1:${traefikPort}:443"]
    volumes: ["${layoutOf(root).traefik}:/apps:ro"]
    networks: [proxy]
networks: { proxy: { external: true } }
`,
};

function answersFor({ questions }: Template) {
  const answer = {
    folder: (id: string) => `${media}/${id}`,
    text: () => "test",
    password: () => password,
    choice: () => "",
    file: () => "",
  };
  const ofFormat = { name: "sam", email: mail, lan: lanAddress };
  return Object.fromEntries(
    questions.map((one) => [
      one.id,
      one.options
        ? one.options[0]!.value
        : one.format
          ? ofFormat[one.format]
          : (one.default ?? answer[one.kind](one.id)),
    ]),
  );
}

/** What a den would put into Git. */
async function filesFor(template: Template): Promise<Record<string, string>> {
  const surroundings = {
    machine: { id: machine, name: "Home" },
    repo: new Map([
      [".sops.yaml", readFileSync(join(repo.folder, ".sops.yaml"), "utf8")],
      [`${machine}/machine.toml`, `pools = ["${pool}"]\n`],
    ]),
    ...{ pools: [pool], others: [], isKeyMissing: false },
    dens: { role: "main" as const },
  };
  const planned = planInstall(
    template,
    {
      ...{ machine, name: template.name, template: template.id },
      ...{ address: `${template.id}.example.com`, updatesItself: true },
      access: "everyone",
      answers: answersFor(template),
    },
    surroundings,
  );
  if ("mistakes" in planned) throw new Error(JSON.stringify(planned));
  const files = new Map(planned.files);
  if (planned.secrets.length > 0) {
    const plain = join(folder, "plain");
    // The encoding of the agent, which takes every character as it is.
    const values = Object.fromEntries(
      await Promise.all(
        planned.secrets.map(async (one) => [one.name, await finalValue(one)]),
      ),
    ) as Record<string, string>;
    const lines = Object.keys(values).map((name) => `${name}=x\n`);
    writeFileSync(plain, lines.join(""), { mode: 0o600 });
    const types = ["--input-type", "dotenv", "--output-type", "dotenv"];
    must("sops", "encrypt", "--age", recipient, ...types, "--in-place", plain);
    for (const [name, value] of Object.entries(values)) {
      const { exitCode, stderr } = Bun.spawnSync(
        [
          ...["sops", "set", ...types, plain],
          ...[`["${name}"]`, JSON.stringify(value)],
        ],
        { env: { ...process.env, SOPS_AGE_KEY_FILE: keyFile } },
      );
      if (exitCode !== 0) throw new Error(stderr.toString());
    }
    files.set("secrets.env", readFileSync(plain, "utf8"));
    rmSync(plain);
  }
  const problems = checkFinished(files, template.id, surroundings);
  if (problems.length > 0) throw new Error(problems.join(" "));
  return Object.fromEntries(files);
}

const imagesOf = (files: Record<string, string>) =>
  [...files["compose.yaml"]!.matchAll(/^ +image: (.+)$/gm)].map(
    ([, name]) => name!,
  );
const seconds = (since: number) =>
  `${((performance.now() - since) / 1000).toFixed(1)} sec`;

async function test(template: Template) {
  const { id, opens } = template;
  const trial = trials[id];
  if (!trial) throw new Error(`There's no trial for ${id} in this script`);
  const files = await filesFor(template);
  const images = imagesOf(files).map((name) => ({
    ...{ name, wasThere: docker("images", "--quiet", name) !== "" },
  }));
  const host = `${id}.example.com`;
  const ask = askHost(host);
  const place: Place = {
    data: layoutOf(root).app(id).data,
    address: () => {
      const format = "{{.NetworkSettings.Networks.proxy.IPAddress}}";
      const name = `${id}-${opens!.service}-1`;
      return `${docker("inspect", "--format", format, name)}:${opens!.port}`;
    },
  };
  const openPage = async () => {
    const reply = await ask(trial.page);
    const next = reply.headers.get("Location");
    if (!next) return `${reply.status}`;
    const { pathname } = new URL(next, `https://${host}`);
    return `${reply.status} to ${pathname}, ${(await ask(pathname)).status}`;
  };
  console.log(id);
  try {
    let since = performance.now();
    let step = "";
    await engine.deploy(id, repo.save(id, files), {}, (title) => {
      if (step) console.log(`  ${step}: ${seconds(since)}`);
      since = performance.now();
      step = title;
    });
    console.log(`  ${step}: ${seconds(since)}`);
    for (const { name } of images) {
      const size = docker("image", "ls", "--format", "{{.Size}}", name);
      console.log(`  ${name}, ${size}`);
    }
    console.log(`  page ${trial.page}: ${await openPage()}`);
    const written = await trial.write(ask, place);

    await engine.stop(id);
    since = performance.now();
    await engine.start(id);
    console.log(`  second start: ${seconds(since)}`);
    console.log(`  page ${trial.page}: ${await openPage()}`);
    const found = await trial.check(ask, place);
    if (found !== written) {
      throw new Error(`It wrote ${written} and found ${found} after a restart`);
    }
    await trial.serve?.(ask, place);
    const memory = docker(
      ...["stats", "--no-stream", "--format", "{{.Name}} {{.MemUsage}}"],
    )
      .split("\n")
      .filter((line) => line.startsWith(`${id}-`))
      .map((line) => line.replace(/ \/.*$/, ""));
    console.log(`  works, ${memory.join(", ")}`);
  } catch (error) {
    for (const of of [undefined, "failed"] as const) {
      const lines = await engine
        .logs(id, { lines: 40, ...(of && { of }) })
        .catch(() => []);
      for (const { service, text } of lines)
        console.log(`  ${service}: ${text}`);
    }
    throw error;
  } finally {
    await engine.remove(id, { keepData: false }).catch(() => {});
    repo.write(`${machine}/${id}`, undefined);
    repo.commit();
    for (const { name, wasThere } of images) {
      // The agent takes most of them away with the app.
      const isThere = docker("images", "--quiet", name) !== "";
      if (isThere && !wasThere) docker("rmi", name);
    }
  }
}

const wanted = process.argv.slice(2);
const unknown = wanted.find((id) => !catalog.some((one) => one.id === id));
if (unknown) {
  console.error(`There's no template "${unknown}".`);
  process.exit(1);
}
mkdirSync(media, { recursive: true });
const failed: string[] = [];
try {
  await engine.deploy(traefik, repo.save(traefik, traefikFiles));
  for (const template of catalog) {
    if (wanted.length > 0 && !wanted.includes(template.id)) continue;
    try {
      await test(template);
    } catch (error) {
      failed.push(template.id);
      const reason = error instanceof Error ? error.message : String(error);
      console.error(`  failed: ${reason}`);
    }
  }
} finally {
  await engine.remove(traefik, { keepData: false }).catch(() => {});
  for (const place of [media, folder]) {
    if (statSync(place, { throwIfNoEntry: false })) {
      rmSync(place, { recursive: true, force: true });
    }
  }
}
if (failed.length > 0) {
  console.error(`Failed: ${failed.join(", ")}`);
  process.exit(1);
}
process.exit(0);
