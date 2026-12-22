// Starts the apps of the catalog for real, one after the other: `bun scripts/test-templates.ts [ids...]`.
// Each one gets test answers, a folder of its own and a port on this machine. It is asked for its page and
// writes something, then it stops, starts again on the same data and has to know it still. Needs Docker with
// Compose. Removes everything that it made, and the images that weren't there before.
import { chmod, mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { $ } from "bun";
import { catalog } from "../src/features/apps/install/catalog.ts";
import {
  checkAnswers,
  expose,
  passwordName,
  renderCompose,
  type Template,
} from "../src/features/apps/install/template.ts";

/** Sends a request the way a reverse proxy would. */
type Ask = (path: string, init?: RequestInit) => Promise<Response>;
type Trial = {
  /** The main page. */
  page: string;
  /** Returns what `check` needs to find it again. */
  write: (ask: Ask, app: { data: string; port: number }) => Promise<string>;
  /** Returns the same text as `write` when the app still knows it. */
  check: (ask: Ask, app: { data: string; port: number }) => Promise<string>;
};

const helper = "alpine:3.22";
const outside = "dentest-tpl-outside";
const zone = "Europe/Berlin";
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
const keyOf = async (data: string) =>
  (
    await $`docker run --rm -v ${data}:/data:ro ${helper} sha256sum /data/data/rsa_key.pem`.text()
  ).trim();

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
    async write(_, { port }) {
      await kuma(port, "setup", "test", "Test-password-1");
      return "false";
    },
    // It asks for a new account only when it has forgotten the first one.
    check: async (_, { port }) => String(await kuma(port, "needSetup")),
  },
  vaultwarden: {
    page: "/",
    // An account needs the cryptography of its apps. This key signs every login.
    write: (_, { data }) => keyOf(data),
    check: (_, { data }) => keyOf(data),
  },
};

/** Uptime Kuma has no HTTP API, so this speaks as much of Socket.IO as one question needs. */
function kuma(port: number, ...message: string[]): Promise<unknown> {
  const { promise, resolve, reject } = Promise.withResolvers<unknown>();
  const socket = new WebSocket(
    `ws://127.0.0.1:${port}/socket.io/?EIO=4&transport=websocket`,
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

function freePort(): number {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response(),
  });
  const { port } = server;
  void server.stop(true);
  return port!;
}

function answersFor({ questions }: Template, folder: string) {
  const answer = {
    folder: (id: string) => join(folder, id),
    text: () => "test",
    password: () => password,
    choice: () => "",
    "time-zone": () => zone,
  };
  return Object.fromEntries(
    questions.map((one) => [one.id, one.default ?? answer[one.kind](one.id)]),
  );
}

function fileFor(
  template: Template,
  answers: Record<string, string>,
  { data, port, host }: { data: string; port: number; host: string },
): string {
  const problems = checkAnswers(template, answers);
  if (problems.length > 0) throw new Error(JSON.stringify(problems));
  const rendered = renderCompose(template.compose, {
    ...answers,
    data,
    url: `https://${host}`,
    host,
    time_zone: zone,
  });
  const file = expose(rendered, template.service, {
    labels: { "homepage.name": template.name },
    networks: [outside],
    port: { host: port, container: template.port },
  });
  // Nobody else in the network should reach it.
  return file.replace(`"${port}:`, `"127.0.0.1:${port}:`);
}

async function imagesOf(file: string): Promise<{ name: string; id: string }[]> {
  const names = [...file.matchAll(/^ +image: (.+)$/gm)].map(
    ([, name]) => name!,
  );
  const ids = await Promise.all(
    names.map((name) =>
      $`docker image inspect -f ${"{{.Id}}"} ${name}`.quiet().nothrow().text(),
    ),
  );
  return names.map((name, i) => ({ name, id: ids[i]!.trim() }));
}

async function test(template: Template) {
  const { id } = template;
  const trial = trials[id];
  if (!trial) throw new Error(`There's no trial for ${id} in this script`);
  const project = `dentest-tpl-${id}`;
  const root = await mkdtemp(join(tmpdir(), `${project}-`));
  const data = join(root, "data");
  const compose = join(root, "compose.yaml");
  const port = freePort();
  const host = `${id}.example.com`;
  const env = {
    ...process.env,
    ...Object.fromEntries([
      ...template.secrets.map(({ name, length }) => [
        name,
        crypto.randomUUID().replaceAll("-", "").repeat(4).slice(0, length),
      ]),
      ...template.questions
        .filter(({ kind }) => kind === "password")
        .map((question) => [passwordName(question.id), password]),
    ]),
  };
  const docker = (...words: string[]) =>
    $`docker compose -p ${project} -f ${compose} ${words}`.env(env).quiet();
  const ask: Ask = async (path, init) => {
    const reply = await fetch(`http://127.0.0.1:${port}${path}`, {
      ...init,
      headers: {
        ...(init?.headers as Record<string, string>),
        Host: host,
        "X-Forwarded-Proto": "https",
      },
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
    if (reply.status >= 400) {
      throw new Error(
        `${path} answered ${reply.status}: ${await reply.text()}`,
      );
    }
    return reply;
  };
  const start = async () => {
    // Only now, because a cleanup elsewhere would take an unused network along.
    await $`docker network create ${outside}`.quiet().nothrow();
    const begin = performance.now();
    await docker("up", "-d", "--wait", "--wait-timeout", "600");
    return `${((performance.now() - begin) / 1000).toFixed(1)} sec`;
  };
  const openPage = async () => {
    const reply = await ask(trial.page);
    const next = reply.headers.get("Location");
    if (!next) return `${reply.status}`;
    const { pathname } = new URL(next, `https://${host}`);
    return `${reply.status} to ${pathname}, ${(await ask(pathname)).status}`;
  };

  // The folders of the answers don't exist, so Docker makes them as root.
  const answers = answersFor(template, join(root, "answers"));
  const file = fileFor(template, answers, { data, port, host });
  const before = await imagesOf(file);
  try {
    await chmod(root, 0o755);
    await Bun.write(compose, file);
    for (const folder of ["", ...template.data.folders]) {
      await mkdir(join(data, folder), { recursive: true });
    }
    const { owner } = template.data;
    if (owner) {
      const folders = ["", ...template.data.folders].map((one) =>
        join("/data", one),
      );
      await $`docker run --rm -v ${data}:/data ${helper} chown ${owner} ${folders}`.quiet();
    }

    const pull = performance.now();
    await docker("pull");
    const pulled = ((performance.now() - pull) / 1000).toFixed(1);
    const images = await imagesOf(file);
    const sizes = await Promise.all(
      images.map(({ name }) =>
        $`docker image ls --format ${"{{.Size}}"} ${name}`.text(),
      ),
    );
    console.log(`${id}: downloaded in ${pulled} sec`);
    for (const [i, { name }] of images.entries()) {
      console.log(`  ${name}, ${sizes[i]!.trim()}`);
    }

    console.log(`  first start: healthy after ${await start()}`);
    console.log(`  page ${trial.page}: ${await openPage()}`);
    const written = await trial.write(ask, { data, port });
    await docker("down");

    // The second start goes without the optional answers, which tests that those can be left out.
    const fewer = { ...answers };
    for (const one of template.questions) if (one.optional) fewer[one.id] = "";
    await Bun.write(compose, fileFor(template, fewer, { data, port, host }));
    console.log(`  second start: healthy after ${await start()}`);
    console.log(`  page ${trial.page}: ${await openPage()}`);
    const found = await trial.check(ask, { data, port });
    if (found !== written) {
      throw new Error(`It wrote ${written} and found ${found} after a restart`);
    }
    const used =
      await $`docker run --rm -v ${root}:/work:ro ${helper} du -sh /work`.text();
    console.log(`  data kept, ${used.split("\t")[0]} in its folders`);
  } catch (error) {
    console.log(await docker("logs", "--tail", "40").nothrow().text());
    if (error instanceof $.ShellError) {
      throw new Error(error.stderr.toString(), { cause: error });
    }
    throw error;
  } finally {
    await docker("down", "--volumes", "--timeout", "10").nothrow();
    await $`docker network rm ${outside}`.quiet().nothrow();
    // Some files belong to users that only exist in the images.
    await $`docker run --rm -v ${root}:/work ${helper} find /work -mindepth 1 -delete`
      .quiet()
      .nothrow();
    await $`rmdir ${root}`.quiet().nothrow();
    for (const { name, id: had } of before) {
      if (!had) await $`docker rmi ${name}`.quiet().nothrow();
    }
  }
}

const wanted = process.argv.slice(2);
const unknown = wanted.find((id) => !catalog.some((one) => one.id === id));
if (unknown) {
  console.error(`There's no template "${unknown}".`);
  process.exit(1);
}
const failed: string[] = [];
for (const template of catalog) {
  if (wanted.length > 0 && !wanted.includes(template.id)) continue;
  try {
    await test(template);
  } catch (error) {
    failed.push(template.id);
    const reason = error instanceof Error ? error.message : String(error);
    console.error(`${template.id} failed: ${reason}`);
  }
}
if (failed.length > 0) {
  console.error(`Failed: ${failed.join(", ")}`);
  process.exit(1);
}
