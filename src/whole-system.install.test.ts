import { afterAll, beforeAll, expect, test as anyTest } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ImageFacts } from "./core/drivers.ts";
import type {
  InstallPlan,
  InstallRequest,
} from "./features/apps/install/shared.ts";
import { machineId, wholeSystem, type WholeSystem } from "./whole-system.ts";

const digest = `sha256:${"a".repeat(64)}`;
/** What the registry says, so that nothing here asks a real one. */
const facts = (image: string): ImageFacts => ({
  image: image.includes(":") ? image : `${image}:1.0.0@${digest}`,
  ...{ volumes: [], ports: [] },
});

/** The machine encrypts the passwords of an app with it. */
const test = anyTest.skipIf(!Bun.which("sops"));

let system: WholeSystem;
beforeAll(async () => {
  system = await wholeSystem(
    {
      [`${machineId}/machine.toml`]: 'pools = ["tank"]\n',
      [`${machineId}/wiki/compose.yaml`]: `services:
  wiki:
    image: wiki:1.0.0
    networks: [proxy]
networks: { proxy: { external: true } }
`,
      [`${machineId}/wiki/traefik.yaml`]: `http:
  routers:
    wiki:
      rule: Host(\`wiki.example.com\`)
      entryPoints: [websecure]
      service: wiki
      tls: { certResolver: letsencrypt }
  services:
    wiki: { loadBalancer: { servers: [{ url: "http://wiki" }] } }
`,
    },
    { describeImage: async (image) => facts(image) },
  );
  await system.join();
  system.startAgent();
  await system.until(system.app("wiki"), "the first app");
}, 30_000);
afterAll(() => system.stop());

const request = (more: Partial<InstallRequest>): InstallRequest => ({
  ...{ machine: machineId, name: "News", address: "news.example.com" },
  ...{ answers: {}, updatesItself: false, access: "everyone" },
  ...more,
});

async function ask<T>(path: string, body: unknown): Promise<T> {
  const response = await system.post(path, body);
  return (await response.json()) as T;
}

/** Looks at the plan and agrees to it, as a person does. */
async function install(wanted: InstallRequest) {
  const plan = await ask<InstallPlan & { mistakes?: unknown }>(
    "/api/install/plan",
    wanted,
  );
  if (plan.mistakes) throw new Error(JSON.stringify(plan.mistakes));
  const id = await system.begin("/api/install/start", {
    ...wanted,
    plan: plan.id,
  });
  return { plan, id };
}

const inGit = (path: string) => system.github.file(`${machineId}/${path}`);
const pasted = `services:
  web:
    image: news
    ports: ["8080:80"]
    environment:
      ADMIN_PASSWORD: a very secret word
    volumes: ["data:/data"]
volumes: { data: {} }
`;
const news = { compose: pasted, opens: { service: "web", port: 80 } };

test("an app with passwords waits until Git has the key of the machine", async () => {
  const refused = await ask("/api/install/plan", request(news));
  expect(refused).toMatchObject({
    mistakes: [
      { field: "machine", text: expect.stringContaining("save its key first") },
    ],
  });
  const { publicKey } = await system.until(
    ({ machines }) => machines[0]!.missingKey,
    "the key that Git doesn't have",
  );
  await system.post("/api/machines/save-key", { id: machineId, publicKey });
  await system.until(
    ({ machines }) => !machines[0]!.missingKey,
    "the key in Git",
  );
}, 20_000);

test("a pasted file becomes an app with one commit", async () => {
  const before = (await system.github.log()).length;
  const { plan, id } = await install(request(news));
  expect(plan).toMatchObject({
    appId: `${machineId}/news`,
    url: "https://news.example.com",
    secrets: ["ADMIN_PASSWORD"],
  });
  // The password itself is in no answer.
  expect(JSON.stringify(plan)).not.toContain("a very secret word");

  const done = await system.endOf(id);
  expect(done).toMatchObject({ status: "succeeded", title: "Install News" });
  expect(done.steps.map(({ title }) => title)).toEqual([
    "Encrypting the passwords",
    "Saving the app in Git",
    "Waiting until the machine sees the app",
    "Getting the new version from Git",
    "Checking the new version",
    "Downloading images",
    "Installing the new version",
    "Starting the app",
    "Waiting until it works",
  ]);
  const log = await system.github.log();
  expect(log.length).toBe(before + 1);
  expect(log[0]).toBe("Install News");

  expect(await inGit("news/compose.yaml")).toBe(`services:
  web:
    image: news:1.0.0@${digest}
    environment:
      ADMIN_PASSWORD: \${ADMIN_PASSWORD}
    volumes: ["\${APP_DATA}/data:/data"]
    restart: unless-stopped
    labels:
      homepage.name: News
      homepage.icon: news.png
    networks:
      - default
      - proxy
networks:
  proxy:
    external: true
`);
  // As the other apps of the machine have it.
  expect(await inGit("news/traefik.yaml")).toContain(
    "certResolver: letsencrypt",
  );
  expect(await inGit("news/app.toml")).toBe('updates = "ask"\n');
  const secrets = await inGit("news/secrets.env");
  expect(secrets).toContain("ADMIN_PASSWORD=ENC[");
  expect(secrets).not.toContain("secret word");
  const own = join(system.agentFolder, "secrets/news/.env");
  expect(readFileSync(own, "utf8")).toContain("a very secret word");

  const app = system.app("news")(await system.read());
  expect(app).toMatchObject({
    ...{ name: "News", state: "running", canRemove: true },
    links: [{ url: "https://news.example.com/" }],
  });
  expect(JSON.stringify(await system.read())).not.toContain("secret word");
  expect(system.agentLog()).not.toContain("secret word");
}, 30_000);

test("the name and the address of an app can't be used twice", async () => {
  const { mistakes } = await ask<{ mistakes: { field: string }[] }>(
    "/api/install/plan",
    request(news),
  );
  expect(mistakes.map(({ field }) => field)).toEqual(["name", "address"]);
});

test("of two installs at once, only one gets the address", async () => {
  const wanted = ["One", "Two"].map((name) =>
    request({ ...news, name, address: "same.example.com" }),
  );
  const plans = await Promise.all(
    wanted.map((one) => ask<InstallPlan>("/api/install/plan", one)),
  );
  const ids = await Promise.all(
    wanted.map((one, i) =>
      system.begin("/api/install/start", { ...one, plan: plans[i]!.id }),
    ),
  );
  const [first, second] = await Promise.all(ids.map((id) => system.endOf(id)));
  expect([first!.status, second!.status]).toEqual(["succeeded", "failed"]);
  expect(second!.problem).toBe(
    "Another app already has this address. Nothing was installed.",
  );
  await expect(inGit("two/compose.yaml")).rejects.toThrow();
}, 30_000);

test("a password in an address from .env stays out of Git", async () => {
  const wanted = request({
    compose: `services:
  web: { image: news, environment: { DATABASE_URL: "\${DATABASE_URL}" } }
`,
    env: "DB_PASSWORD=hunter2xyz\nDATABASE_URL=postgres://a:${DB_PASSWORD}@db/a",
    ...{ name: "Url", address: "url.example.com", opens: news.opens },
  });
  const { plan, id } = await install(wanted);
  expect(plan.secrets).toEqual(["DB_PASSWORD"]);
  expect(await system.endOf(id)).toMatchObject({ status: "succeeded" });
  expect(await inGit("url/compose.yaml")).toContain(
    "postgres://a:${DB_PASSWORD}@db/a",
  );
  const own = join(system.agentFolder, "secrets/url/.env");
  expect(readFileSync(own, "utf8")).toContain("hunter2xyz");
}, 30_000);

test("an install that doesn't work leaves nothing behind", async () => {
  const before = await system.github.log();
  const { id } = await install(
    request({
      ...news,
      ...{ name: "Broken", address: "broken.example.com" },
      compose: pasted.replace("image: news", "image: broken:1.0.0-crashes"),
    }),
  );
  const failed = await system.endOf(id);
  expect(failed.status).toBe("failed");
  expect(failed.problem).toContain("ends again and again");
  expect(failed.problem).toEndWith(
    "Nothing of Broken is left on the machine or in Git.",
  );
  await expect(inGit("broken/compose.yaml")).rejects.toThrow();
  expect((await system.github.log()).slice(0, 2)).toEqual([
    "Take Broken out again, because its install failed",
    "Install Broken",
  ]);
  expect((await system.github.log()).slice(2)).toEqual(before);
  for (const folder of ["apps", "deployed", "secrets", "traefik"]) {
    const all = readdirSync(join(system.agentFolder, folder));
    expect(all.filter((name) => name.includes("broken"))).toEqual([]);
  }
  await system.until(
    (state) => !system.app("broken")(state),
    "the end of the app",
  );
}, 30_000);

test("a den that restarts goes on with an install", async () => {
  const goOn = system.holdDocker();
  const { id } = await install(
    request({ ...news, name: "Later", address: "later.example.com" }),
  );
  await system.until(
    ({ operations }) =>
      operations
        .find((one) => one.id === id)
        ?.steps.some(({ title }) => title === "Starting the app"),
    "the start of the app",
  );
  await system.stopDen();
  await system.startDen();
  goOn();
  expect(await system.endOf(id)).toMatchObject({ status: "succeeded" });
  await system.until(
    (state) => system.app("later")(state)?.state === "running",
    "the app",
  );
}, 30_000);

test("a den that restarts takes a failed install back", async () => {
  const goOn = system.holdDocker();
  const { id } = await install(
    request({
      ...news,
      ...{ name: "Never", address: "never.example.com" },
      compose: pasted.replace("image: news", "image: never:1.0.0-crashes"),
    }),
  );
  await system.until(
    ({ operations }) =>
      operations
        .find((one) => one.id === id)
        ?.steps.some(({ title }) => title === "Starting the app"),
    "the start of the app",
  );
  await system.stopDen();
  await system.startDen();
  goOn();
  const failed = await system.endOf(id);
  expect(failed.problem).toEndWith(
    "Nothing of Never is left on the machine or in Git.",
  );
  await expect(inGit("never/compose.yaml")).rejects.toThrow();
}, 30_000);

test("a den that restarts right after the commit goes on too", async () => {
  // The commit gets through, but the den ends before it hears of that.
  const reached = Promise.withResolvers<void>();
  system.github.intercept((name, go) => {
    if (!name.startsWith("PATCH /git/refs")) return undefined;
    return go().then(() => {
      reached.resolve();
      return new Promise<Response>(() => {});
    });
  });
  const { id } = await install(
    request({ ...news, name: "Early", address: "early.example.com" }),
  );
  await reached.promise;
  await system.stopDen();
  system.github.intercept(() => undefined);
  await system.startDen();
  expect(await system.endOf(id)).toMatchObject({ status: "succeeded" });
  await system.until(
    (state) => system.app("early")(state)?.state === "running",
    "the app",
  );
}, 30_000);

test("removing an app takes it out of Git and keeps its data", async () => {
  const app = system.app("news")(await system.read())!;
  const done = await system.change("/api/apps/remove", {
    ...{ id: app.id, installed: app.installed, keepData: true, fromGit: true },
  });
  expect(done).toMatchObject({ status: "succeeded" });
  expect(done.steps.at(-1)?.title).toBe("Taking it out of Git");
  await expect(inGit("news/compose.yaml")).rejects.toThrow();
  // Everything else is still there.
  expect(await inGit("wiki/compose.yaml")).toContain("wiki:1.0.0");
  await system.until((state) => !system.app("news")(state), "the end of it");
  const kept = readdirSync(join(system.agentFolder, "removed"));
  expect(kept.some((name) => name.startsWith("news-"))).toBeTrue();
}, 30_000);

test("an app can also stay in Git, and go from there later", async () => {
  const app = system.app("later")(await system.read())!;
  await system.change("/api/apps/remove", {
    ...{ id: app.id, installed: app.installed, keepData: false },
    fromGit: false,
  });
  const left = system.app("later")(await system.read());
  expect(left).toMatchObject({ startInstalls: true });
  expect(existsSync(join(system.agentFolder, "apps/later"))).toBeFalse();
  const done = await system.change("/api/apps/remove", {
    ...{ id: app.id, keepData: false, fromGit: true },
  });
  expect(done).toMatchObject({ status: "succeeded" });
  await system.until((state) => !system.app("later")(state), "the end of it");
}, 30_000);

test("an app from the catalog is installed with the answers", async () => {
  const wanted = request({
    ...{ template: "miniflux", name: "Miniflux", updatesItself: true },
    address: "feeds.example.com",
    answers: { admin_user: "sam", admin_password: "it's $5 #1" },
  });
  const { plan, id } = await install(wanted);
  expect(plan.secrets).toEqual(["DB_PASSWORD", "ADMIN_PASSWORD"]);
  const done = await system.endOf(id);
  expect(done).toMatchObject({
    status: "succeeded",
    firstStep: { text: expect.stringContaining("Open Miniflux") },
  });
  expect(await inGit("miniflux/compose.yaml")).toContain("ADMIN_USERNAME: sam");
  expect(await inGit("miniflux/app.toml")).toBe('updates = "auto"\n');
  const own = readFileSync(
    join(system.agentFolder, "secrets/miniflux/.env"),
    "utf8",
  );
  expect(own).toMatch(/DB_PASSWORD=.{32,}/);
  expect(system.app("miniflux")(await system.read())).toMatchObject({
    ...{ name: "Miniflux", state: "running", updatesItself: true },
  });
}, 30_000);

test("a start is refused when the plan isn't the one that somebody saw", async () => {
  const wanted = request({
    ...news,
    name: "Other",
    address: "other.example.com",
  });
  const response = await system.post("/api/install/start", {
    ...wanted,
    plan: "something else",
  });
  expect(response.status).toBe(409);
});
