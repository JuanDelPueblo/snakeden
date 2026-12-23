// Installs the apps of the catalog for real, one after the other: `bun scripts/test-templates.ts [ids...]`.
// Each one gets test answers, goes through the plan of the den and the engine of the agent, and is asked for
// its page through Traefik. It writes something, then it stops, starts again and has to know it still.
// Needs root, sops, age-keygen and Docker with Compose. DOCKER_SOCKET names another socket. Removes
// everything that it made, and the images that weren't there before.
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { request as requestSecurely } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAppEngine } from "../src/agent/apps/engine.ts";
import { layoutOf } from "../src/agent/apps/layout.ts";
import { machine, TestRepo } from "../src/agent/apps/test-machine.ts";
import { catalog } from "../src/features/apps/install/catalog.ts";
import { makePassword } from "../src/features/apps/install/install.ts";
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
};

const socket = process.env.DOCKER_SOCKET ?? "/var/run/docker.sock";
const traefik = "dentest-tpl-traefik";
const traefikImage = "traefik:v3.8.3";
const traefikPort = 14_443;
const pool = "dentest-templates";
// These characters mean something to Compose, YAML and shells.
const password = `Test $HOME #1: "it's"`;
const mail = "test@example.com";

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
const hashOf = (file: string) =>
  new Bun.CryptoHasher("sha256").update(readFileSync(file)).digest("hex");
const keyOf = (data: string) => hashOf(join(data, "data/rsa_key.pem"));

const trials: Record<string, Trial> = {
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
              headers: { ...(location && { location }) },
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
const keyFile = join(folder, "key");
must("age-keygen", "-o", keyFile);
const recipient = must("age-keygen", "-y", keyFile);
const repo = new TestRepo(join(folder, "config"));
repo.write(
  ".sops.yaml",
  `creation_rules:\n  - path_regex: ^${machine}/\n    age: ${recipient}\n`,
);
repo.write(`${machine}/machine.toml`, `pools = ["${pool}"]\n`);
const engine = createAppEngine({
  ...{ machine, repo: { url: repo.folder }, keyFile },
  ...{ root, socket, home: join(folder, "home") },
  traefik: { host: "127.0.0.1", port: traefikPort },
  firewall: { open: async () => {} },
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
  return Object.fromEntries(
    questions.map((one) => [one.id, one.default ?? answer[one.kind](one.id)]),
  );
}

/** What a den would put into Git. */
function filesFor(template: Template): Record<string, string> {
  const surroundings = {
    machine: { id: machine, name: "Home" },
    repo: new Map([
      [".sops.yaml", readFileSync(join(repo.folder, ".sops.yaml"), "utf8")],
      [`${machine}/machine.toml`, `pools = ["${pool}"]\n`],
    ]),
    ...{ pools: [pool], others: [], isKeyMissing: false },
  };
  const planned = planInstall(
    template,
    {
      ...{ machine, name: template.name, template: template.id },
      ...{ address: `${template.id}.example.com`, updatesItself: true },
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
      planned.secrets.map(({ name, value, length }) => [
        name,
        value ?? makePassword(length),
      ]),
    );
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
  const files = filesFor(template);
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
