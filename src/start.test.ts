import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { createECDH, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newKey } from "./core/key-text.ts";
import { loginSecret } from "./core/login-secret.ts";
import { Sessions } from "./core/session.ts";
import { type Settings, readSettings } from "./core/settings.ts";
import type { DenState, LogLine, Operation } from "./core/types.ts";
import { TestAuthenticator } from "./core/test-authenticator.ts";
import { builtApp } from "./core/web-files.ts";
import { sampleHomelab } from "./drivers/sample/index.ts";
import type {
  NotificationPage,
  TopicSettings,
  PushDevice,
} from "./features/notifications/shared.ts";
import { start } from "./start.ts";

const day = 24 * 60 * 60 * 1000;
const origin = "https://den.example.com";
const password = "a long password";
const sessionKey = "k".repeat(32);
const folder = mkdtempSync(join(tmpdir(), "snakeden-"));
let den: ReturnType<typeof start>;
let cookie: string;

beforeAll(async () => {
  await Bun.write(join(folder, "web/index.html"), "<title>SnakeDen</title>");
  await Bun.write(join(folder, "web/assets/a-1.js"), "1");
  const settings: Settings = {
    ...readSettings({
      DEN_URL: origin,
      DEN_PASSWORD: password,
      DEN_SESSION_KEY: sessionKey,
      SAMPLE: "homelab",
      DEN_DATA: join(folder, "data"),
    }),
    port: 0,
  };
  den = start(
    settings,
    (_, receive) => sampleHomelab("homelab", 0.01, receive),
    await builtApp(join(folder, "web")),
    { webVersion: "1abc" },
  );
  const login = await post("/api/login", { password });
  expect(login.status).toBe(200);
  cookie = login.headers.get("set-cookie")!.split(";")[0]!;
  await until((state) => (state.pools?.length ?? 0) > 0);
});

afterAll(async () => {
  await den.stop();
  rmSync(folder, { recursive: true });
});

function get(path: string, headers: Record<string, string> = { cookie }) {
  return fetch(new URL(path, den.server.url), { headers });
}

function post(path: string, body: unknown, headers = {}) {
  return fetch(new URL(path, den.server.url), {
    method: "POST",
    headers: { origin, ...(cookie && { cookie }), ...headers },
    body: JSON.stringify(body),
  });
}

/** The cookie of somebody who logged in that long ago and hasn't been back since. */
function cookieFrom(ageMs: number): string {
  const secret = loginSecret({ password, sessionKey });
  const sessions = new Sessions(new URL(origin), () => secret);
  return sessions.create(Date.now() - ageMs)[0]!.split(";")[0]!;
}

/** Reads a stream as a browser would, and closes it when the caller stops reading. */
async function* events(path: string): AsyncGenerator<[string, unknown]> {
  const response = await get(path);
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  let rest = "";
  const decoder = new TextDecoder();
  for await (const chunk of response.body!) {
    const parts = (rest + decoder.decode(chunk, { stream: true })).split(
      "\n\n",
    );
    rest = parts.pop()!;
    for (const part of parts) {
      const [, name, data] = /^event: (.+)\ndata: (.+)$/.exec(part)!;
      yield [name!, JSON.parse(data!)];
    }
  }
}

/** Follows the live state until it matches. */
async function until(
  matches: (state: Partial<DenState>) => boolean,
): Promise<DenState> {
  let state: Partial<DenState> = {};
  for await (const [name, change] of events("/api/events")) {
    if (name !== "state") continue;
    state = { ...state, ...(change as Partial<DenState>) };
    if (matches(state)) return state as DenState;
  }
  throw new Error("The stream ended too early.");
}

test("a stream begins with the whole state, and then says which web app the den serves", async () => {
  const names: string[] = [];
  for await (const [name, change] of events("/api/events")) {
    names.push(name);
    if (name === "app") expect(change).toEqual({ version: "1abc" });
    if (names.length === 2) break;
  }
  expect(names).toEqual(["state", "app"]);
});

test("nothing but the login and the app is there for strangers", async () => {
  for (const path of [
    "/api/events",
    "/api/operations",
    "/api/apps/logs?id=home-server/jellyfin",
    "/api/unknown",
  ]) {
    const response = await get(path, {});
    expect(response.status).toBe(401);
    expect(await response.json()).toHaveProperty("problem");
  }
  const action = await post(
    "/api/apps/action",
    { id: "home-server/jellyfin", action: "stop" },
    { cookie: "" },
  );
  expect(action.status).toBe(401);
  expect(await (await get("/api/session", {})).json()).toEqual({
    loggedIn: false,
  });
  expect((await get("/api/health", {})).status).toBe(200);
});

test("a broken address is refused without filling the log", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  for (const host of ["[", "x/api/health?"]) {
    const reply = await new Promise<string>((resolve) => {
      const client = connect(den.server.port!, "localhost", () => {
        client.write(`GET /api/events HTTP/1.1\r\nHost: ${host}\r\n\r\n`);
      });
      client.once("data", (data) => {
        resolve(String(data));
        client.destroy();
      });
    });
    expect(reply).toStartWith("HTTP/1.1 400");
  }
  expect(log).not.toHaveBeenCalled();
  log.mockRestore();
});

test("only the den's own origin may change something", async () => {
  const action = { id: "home-server/jellyfin", action: "stop" };
  for (const stranger of [
    "https://other.example.com",
    "https://home.den.example.com",
    "https://den.example.com.evil.example",
    "https://den.example.com:8443",
    "http://den.example.com",
    "null",
    "",
  ]) {
    const response = await post("/api/apps/action", action, {
      origin: stranger,
    });
    expect(response.status).toBe(403);
    // Not even a login, which could put a stranger's session into the browser.
    const login = await post("/api/login", { password }, { origin: stranger });
    expect(login.status).toBe(403);
  }
  for (const method of ["PUT", "DELETE", "PATCH", "OPTIONS"]) {
    const response = await fetch(new URL("/api/apps/action", den.server.url), {
      method,
      headers: { cookie },
    });
    expect(response.status).toBe(403);
  }
});

test("a page of another app on the domain can't open streams either", async () => {
  // The browser adds the cookie there, and a log keeps the den busy.
  const path = "/api/apps/logs?id=home-server/immich";
  for (const site of ["same-site", "cross-site"]) {
    const response = await get(path, { cookie, "sec-fetch-site": site });
    expect(response.status).toBe(403);
    await response.body?.cancel();
  }
  for (const site of ["same-origin", "none"]) {
    const response = await get(path, { cookie, "sec-fetch-site": site });
    expect(response.status).toBe(200);
    await response.body?.cancel();
  }
});

test("a client that keeps guessing has to wait, and others don't", async () => {
  const guess = (attempt: string, address: string) =>
    post(
      "/api/login",
      { password: attempt },
      { cookie: "", "x-forwarded-for": address },
    );
  const statuses: number[] = [];
  for (let i = 0; i < 6; i++) {
    statuses.push((await guess("wrong", "203.0.113.9")).status);
  }
  expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
  const blocked = await guess(password, "203.0.113.9");
  expect(blocked.status).toBe(429);
  expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
  expect((await guess(password, "203.0.113.10")).status).toBe(200);
});

/** The console of a VM, once it has said something. */
async function openConsole(cookie: string): Promise<WebSocket> {
  const { vms = [] } = await until((state) =>
    Boolean(state.vms?.some(({ state }) => state === "running")),
  );
  const { id } = vms.find(({ state }) => state === "running")!;
  const url = new URL("/api/vms/console", den.server.url);
  url.protocol = "ws:";
  url.search = String(new URLSearchParams({ id, columns: "80", rows: "24" }));
  const socket = new WebSocket(url, {
    headers: { origin, cookie },
  } as unknown as string[]);
  await new Promise((resolve, reject) => {
    socket.onmessage = resolve;
    socket.onclose = reject;
  });
  return socket;
}

/** An answer as the app sends it. */
const inText = (answer: Record<string, string | Buffer>) =>
  Object.fromEntries(
    Object.entries(answer).map(([name, value]) => [
      name,
      typeof value === "string" ? value : value.toString("base64url"),
    ]),
  );

test("a passkey needs the password once, and then opens the den without it", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  const device = new TestAuthenticator();
  const begin = async () =>
    (await (await post("/api/login/passkey/begin", {}, { cookie: "" })).json())
      .request;
  expect(await begin()).toBeUndefined();

  const name = "Phone";
  const wrong = await post("/api/passkeys/begin", { password: "wrong", name });
  // With 401, the app would think that the session has ended.
  expect(wrong.status).toBe(403);
  const request = await (
    await post("/api/passkeys/begin", { password, name })
  ).json();
  const { id } = await (
    await post("/api/passkeys/add", {
      name: "Phone",
      ...inText(device.make(request.challenge)),
    })
  ).json();
  const list = async () =>
    (await (await get("/api/passkeys")).json()).passkeys as object[];
  expect(await list()).toMatchObject([{ id, name: "Phone" }]);

  const logIn = async (change = {}, address = "203.0.113.20") => {
    const answer = device.use((await begin()).challenge);
    return await post(
      "/api/login/passkey",
      { ...inText(answer), ...change },
      { cookie: "", "x-forwarded-for": address },
    );
  };
  const login = await logIn();
  expect(login.status).toBe(200);
  const own = login.headers.get("set-cookie")!.split(";")[0]!;
  const isIn = async (cookie: string) =>
    (await (await get("/api/session", { cookie })).json()).loggedIn;
  expect(await isIn(own)).toBeTrue();
  expect(await (await get("/api/passkeys", { cookie: own })).json()).toEqual({
    passkeys: [expect.objectContaining({ id, isOwn: true })],
  });
  expect((await list())[0]).not.toHaveProperty("isOwn");

  // Wrong ones count together with wrong passwords.
  const statuses: number[] = [];
  for (let i = 0; i < 3; i++) {
    const guess = { password: "wrong" };
    const headers = { cookie: "", "x-forwarded-for": "203.0.113.21" };
    statuses.push((await post("/api/login", guess, headers)).status);
    statuses.push((await logIn({ signature: "AAAA" }, "203.0.113.21")).status);
  }
  expect(statuses).toEqual([401, 401, 401, 401, 401, 429]);
  expect((await logIn({}, "203.0.113.21")).status).toBe(429);
  expect((await logIn({ signature: "no bytes" })).status).toBe(400);

  /** Whether an open stream is over a moment later. */
  const watch = async (cookie: string) => {
    const stopping = new AbortController();
    const { body } = await fetch(new URL("/api/events", den.server.url), {
      headers: { cookie },
      signal: stopping.signal,
    });
    const end = (async () => {
      for await (const _ of body!);
      return true;
    })().catch(() => false);
    return () =>
      Promise.race([end, Bun.sleep(300).then(() => false)]).finally(() =>
        stopping.abort(),
      );
  };
  const [ofPasskey, ofPassword] = [await watch(own), await watch(cookie)];
  const [console1, console2] = [
    await openConsole(own),
    await openConsole(cookie),
  ];
  // The browser that asks for it can be the one that has used it.
  const removed = await post("/api/passkeys/remove", { id }, { cookie: own });
  expect(removed.status).toBe(204);
  expect(await list()).toEqual([]);
  expect(await ofPasskey()).toBeTrue();
  expect(await ofPassword()).toBeFalse();
  expect(console1.readyState).toBe(WebSocket.CLOSED);
  expect(console2.readyState).toBe(WebSocket.OPEN);
  console2.close();
  expect(await isIn(own)).toBeFalse();
  expect(await isIn(cookie)).toBeTrue();
  expect(
    (await post("/api/profile", { name: "A" }, { cookie: own })).status,
  ).toBe(401);
  expect(await begin()).toBeUndefined();
  log.mockRestore();
});

test("a key of the command line can't touch the passkeys, and neither can a stranger", async () => {
  const authorization = `Bearer ${newKey()}`;
  const headers = { cookie: "", authorization };
  const { code } = await (
    await post("/api/keys/ask", { name: "Laptop" }, headers)
  ).json();
  await post("/api/keys/allow", { code, rights: "change" });
  expect((await get("/api/operations", { authorization })).status).toBe(200);

  const paths = ["begin", "add", "rename", "remove"].map(
    (name) => `/api/passkeys/${name}`,
  );
  for (const path of paths) {
    const body = { id: "a", name: "b", password };
    expect((await post(path, body, headers)).status).toBe(403);
    // The cookie next to a key doesn't count.
    const both = await post(path, body, { cookie, authorization });
    expect(both.status).toBe(403);
    expect((await post(path, body, { cookie: "" })).status).toBe(401);
  }
  expect((await get("/api/passkeys", { authorization })).status).toBe(403);
  expect((await get("/api/passkeys", {})).status).toBe(401);
  expect((await post("/api/login/passkey", {}, headers)).status).toBe(403);
});

test("every address shows the app, except unknown requests and old scripts", async () => {
  const page = await get("/apps/home-server/jellyfin", {});
  expect(await page.text()).toContain("<title>SnakeDen");
  const policy = page.headers.get("content-security-policy")!;
  expect(policy).toContain("script-src 'self';");
  expect(policy).toContain("frame-ancestors 'none'");

  const script = await get("/assets/a-1.js", {});
  expect(script.headers.get("cache-control")).toContain("immutable");
  // A service worker asks with "empty".
  for (const wants of ["script", "empty"]) {
    const old = await get("/assets/a-0.js", { "sec-fetch-dest": wants });
    expect(old.status).toBe(404);
  }

  const unknown = await get("/api/unknown");
  expect(unknown.status).toBe(404);
  expect(await unknown.json()).toHaveProperty("problem");
});

test("an action runs once, shows its steps live and ends up in the history", async () => {
  const body = { id: "home-server/navidrome", action: "restart" };
  const isDone = ({ operations }: Partial<DenState>) =>
    operations?.some(
      ({ id, status }) => id === operation.id && status !== "running",
    ) ?? false;

  const [first, second] = await Promise.all([
    post("/api/apps/action", body),
    post("/api/apps/action", body),
  ]);
  expect([first.status, second.status].sort()).toEqual([200, 409]);
  const [accepted, refused] = first.ok ? [first, second] : [second, first];
  const operation = (await accepted.json()) as Operation;
  expect(operation.status).toBe("running");
  expect((await refused.json()) as { problem: string }).toHaveProperty(
    "problem",
  );

  const state = await until(isDone);
  expect(state.operations.find(({ id }) => id === operation.id)).toMatchObject({
    status: "succeeded",
    target: { kind: "app", id: body.id, name: "Navidrome" },
  });
  const history = await get(`/api/operations?target=${body.id}&kind=app`);
  expect(await history.json()).toMatchObject({
    operations: [{ id: operation.id, status: "succeeded" }],
    more: false,
  });
});

test("actions that a target doesn't offer are refused", async () => {
  const cases: [string, unknown, number][] = [
    ["/api/apps/action", { id: "cloud-server/caddy", action: "stop" }, 409],
    ["/api/apps/action", { id: "home-server/mealie", action: "stop" }, 409],
    ["/api/apps/action", { id: "home-server/mealie" }, 409],
    ["/api/apps/action", { id: "home-server/nothing", action: "stop" }, 404],
    ["/api/apps/action", { id: ["home-server/mealie"], action: "start" }, 400],
    ["/api/apps/action", "text", 400],
    [
      "/api/vms/action",
      { id: "home-server/home-assistant", action: "start" },
      409,
    ],
    ["/api/automations/run", { id: "nothing" }, 404],
    ["/api/config/apply", { id: "nothing" }, 404],
  ];
  for (const [path, body, status] of cases) {
    const response = await post(path, body);
    expect([path, response.status]).toEqual([path, status]);
  }
});

test("an update accepts exactly the version that the person saw", async () => {
  const id = "home-server/jellyfin";
  const find = ({ apps = [] }: Partial<DenState>, name = id) =>
    apps.find((app) => app.id === name);
  const before = await until((state) => Boolean(find(state)?.updates));
  const { id: update, commit } = find(before)!.updates![0]!;
  const notes = await get(
    `/api/apps/notes?${new URLSearchParams({ id, update })}`,
  );
  expect(await notes.json()).toEqual({
    notes: expect.stringContaining("10.11.5"),
  });

  const action = { id, action: "update" };
  const other = find(before, "home-server/nextcloud")!.updates![0]!;
  for (const body of [
    action,
    { ...action, update: { id: update } },
    { ...action, update: { id: update, commit: "0000000" } },
    { ...action, update: { id: other.id, commit: other.commit } },
  ]) {
    const response = await post("/api/apps/action", body);
    expect([body, response.status]).toEqual([body, 409]);
  }
  const failing = find(before, "cloud-server/miniflux")!.updates![0]!;
  const refused = await post("/api/apps/action", {
    id: "cloud-server/miniflux",
    action: "update",
    update: { id: failing.id, commit: failing.commit },
  });
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({
    problem: expect.stringContaining("also changes other apps"),
  });

  const response = await post("/api/apps/action", {
    ...action,
    update: { id: update, commit },
  });
  const operation = (await response.json()) as Operation;
  expect(operation.title).toBe("Update Jellyfin to 10.11.5");
  const after = await until(
    (state) =>
      find(state)?.updates === undefined &&
      state.operations?.find((one) => one.id === operation.id)?.status !==
        "running",
  );
  expect(find(after)).toMatchObject({
    updateAvailable: false,
    services: [{ image: "jellyfin/jellyfin:10.11.5" }],
  });
  expect(after.operations.find((one) => one.id === operation.id)).toMatchObject(
    { status: "succeeded" },
  );
});

test("a version on hold leaves an app its own update", async () => {
  const id = "cloud-server/miniflux";
  const find = ({ apps = [] }: Partial<DenState>) =>
    apps.find((app) => app.id === id);
  const before = find(await until((state) => Boolean(find(state)?.updates)))!;
  expect(before.updateAvailable).toBe(false);
  const response = await post("/api/apps/action", { id, action: "update" });
  const operation = (await response.json()) as Operation;
  expect(operation.title).toBe("Update Miniflux");
  const after = await until(({ operations = [] }) =>
    operations.some(
      (one) => one.id === operation.id && one.status === "succeeded",
    ),
  );
  expect(find(after)).toMatchObject({
    services: before.services.map(({ image }) => ({ image })),
    updates: before.updates!,
  });
});

test("nobody installs other changes in Git without having seen them", async () => {
  const id = "home-server/grafana";
  const find = ({ apps = [] }: Partial<DenState>) =>
    apps.find((app) => app.id === id);
  const app = find(await until((state) => Boolean(find(state)?.otherChanges)))!;
  const { id: update, commit } = app.updates![0]!;
  const action = { id, action: "update", update: { id: update, commit } };
  for (const body of [action, { ...action, otherChanges: "older" }]) {
    const response = await post("/api/apps/action", body);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      problem:
        "Git has other changes for Grafana by now. Look at them and try again.",
    });
  }
  const seen = { ...action, otherChanges: app.otherChanges!.id };
  expect((await post("/api/apps/action", seen)).status).toBe(200);
  await until((state) => find(state)?.updates === undefined);
});

test("config changes from another commit than the person saw aren't applied", async () => {
  const response = await post("/api/config/apply", {
    id: "agent:cloud-server",
    commit: "0000000",
    seen: [
      { id: "memos", kind: "add" },
      { id: "old-wiki", kind: "remove" },
    ],
  });
  const { id } = (await response.json()) as Operation;
  const state = await until(({ operations = [] }) =>
    operations.some((one) => one.id === id && one.status !== "running"),
  );
  expect(state.operations.find((one) => one.id === id)).toMatchObject({
    status: "failed",
    problem: "Git has newer changes. Look at them and apply again.",
  });
  expect(state.configSources[1]?.changes).not.toEqual([]);
});

test("config changes that nobody has seen aren't applied", async () => {
  const seen = [{ id: "memos", kind: "add" }];
  for (const body of [
    { id: "agent:cloud-server" },
    { id: "agent:cloud-server", seen },
    // It was going to be changed when the person looked, and now it would be removed.
    {
      id: "agent:cloud-server",
      seen: [...seen, { id: "old-wiki", kind: "change" }],
    },
  ]) {
    const response = await post("/api/config/apply", body);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      problem: "Git has other changes by now. Look at them and apply again.",
    });
  }
});

test("virtual machines, automations and config changes reach their driver", async () => {
  const { configSources } = await until((state) =>
    Boolean(state.configSources?.length),
  );
  const commit = configSources[1]?.commit?.id;
  const requests = [
    post("/api/vms/action", { id: "home-server/linux-test", action: "start" }),
    post("/api/automations/run", {
      id: "home-server/paperless-ngx/run.export-the-documents",
    }),
    post("/api/config/apply", {
      id: "agent:cloud-server",
      commit,
      seen: [
        { id: "memos", kind: "add" },
        { id: "old-wiki", kind: "remove" },
      ],
    }),
  ];
  const ids = await Promise.all(
    requests.map(async (request) => {
      const response = await request;
      expect(response.status).toBe(200);
      return ((await response.json()) as Operation).id;
    }),
  );
  const state = await until(({ operations = [] }) =>
    ids.every((id) =>
      operations.some((one) => one.id === id && one.status !== "running"),
    ),
  );
  const [vm, automation, config] = ids.map((id) =>
    state.operations.find((one) => one.id === id)!,
  );
  expect(vm!.status).toBe("succeeded");
  expect(automation).toMatchObject({ status: "failed" });
  expect(automation!.problem).toContain("Exit code 1");
  expect(config!.status).toBe("succeeded");
  expect(
    state.configSources.find(({ id }) => id === "agent:cloud-server")?.changes,
  ).toEqual([]);
  expect(state.vms.find(({ name }) => name === "Linux test")?.state).toBe(
    "running",
  );
});

test("logs start with the last lines and then go on", async () => {
  const batches: LogLine[][] = [];
  const path = "/api/apps/logs?id=home-server/immich&lines=20";
  for await (const [name, data] of events(path)) {
    expect(name).toBe("lines");
    batches.push(data as LogLine[]);
    if (batches.length === 3) break;
  }
  expect(batches.map(({ length }) => length)).toEqual([20, 1, 1]);
  expect((await get("/api/apps/logs?id=nothing")).status).toBe(404);
});

test("logging out ends the session in this browser", async () => {
  const response = await post("/api/logout", {});
  // The second one can be left from a home den.
  const [own, shared, ...rest] = response.headers.getSetCookie();
  expect(own).toStartWith("snakeden_session=; Max-Age=0");
  expect(shared).toStartWith("snakeden_shared=; Max-Age=0");
  expect(rest).toEqual([]);
});

test("only the state stream renews a session, so a slow answer can't undo a log-out", async () => {
  const old = { cookie: cookieFrom(2 * day) };
  const stream = await get("/api/events", old);
  expect(stream.headers.get("set-cookie")).toContain("snakeden_session=");
  await stream.body?.cancel();

  const check = await post(
    "/api/config/check",
    { id: "agent:cloud-server" },
    old,
  );
  expect(check.status).toBe(204);
  expect(check.headers.get("set-cookie")).toBeNull();
});

test("every stream ends with the session that opened it", async () => {
  const ending = { cookie: cookieFrom(30 * day - 1500) };
  const paths = ["/api/events", "/api/apps/logs?id=home-server/immich"];
  const ends = await Promise.all(
    paths.map(async (path) => {
      const response = await get(path, ending);
      expect(response.status).toBe(200);
      const ended = response.text().then(() => "ended");
      return Promise.race([ended, Bun.sleep(3500).then(() => "still open")]);
    }),
  );
  expect(ends).toEqual(["ended", "ended"]);
});

test("notifications have a live count, pages and switches", async () => {
  const before = await until(({ notifications }) => notifications!.unread > 0);
  const unread = "/api/notifications?unread&source=topic:doorbell";
  const page = await get(unread);
  const { notifications } = (await page.json()) as NotificationPage;
  expect(notifications).toMatchObject([
    { title: "Someone is at the front door", read: false },
  ]);
  const { id } = notifications[0]!;
  expect((await get(`/api/notifications/one?id=${id}`)).status).toBe(200);
  expect((await get("/api/notifications/one?id=x")).status).toBe(404);
  expect((await get("/api/notifications", {})).status).toBe(401);

  expect((await post("/api/notifications/read", { ids: [id] })).status).toBe(
    204,
  );
  // The den can find something new at any moment, so the number alone doesn't say what has been read.
  await until(
    ({ notifications }) =>
      notifications!.revision > before.notifications.revision,
  );
  expect(await (await get(unread)).json()).toEqual({ notifications: [] });
  let count: number;
  do {
    expect((await post("/api/notifications/read-all", {})).status).toBe(204);
    count = (await until(() => true)).notifications.unread;
  } while (count > 0);

  const change = { id: "topic:doorbell", push: false };
  const sources = await post("/api/notifications/sources", change);
  expect(await sources.json()).toContainEqual({ name: "doorbell", ...change });
  expect(
    (await post("/api/notifications/sources", { id: "x", push: true })).status,
  ).toBe(404);
});

test("topics are added, tested and removed while the den runs", async () => {
  const topics = "/api/notifications/topics";
  const read = async (response: Response) =>
    (await response.json()) as TopicSettings;
  const before = await read(await get(topics));
  expect(before).toMatchObject({
    isSetUp: true,
    address: "https://ntfy.example.com",
  });
  expect(before.topics.map(({ name }) => name)).toEqual([
    ...["backups", "cameras", "doorbell"],
  ]);

  const added = await read(await post(topics, { name: " radarr " }));
  expect(added.topics.at(-1)).toEqual({ name: "radarr" });
  expect((await post(topics, { name: "radarr" })).status).toBe(409);
  expect((await post(topics, { name: "private" })).status).toBe(409);
  expect((await post(topics, { name: "two words" })).status).toBe(400);

  const test = (name: string) => post(`${topics}/test`, { name });
  expect(await (await test("radarr")).json()).toEqual({ isSent: true });
  expect(await (await test("backups")).json()).toEqual({ isSent: false });
  const page = await get("/api/notifications?source=topic:radarr");
  const { notifications } = (await page.json()) as NotificationPage;
  expect(notifications).toMatchObject([{ title: "Test message" }]);
  expect((await read(await get(topics))).topics.at(-1)?.lastAt).toBeDefined();

  const removed = await read(
    await post(`${topics}/remove`, { name: "radarr" }),
  );
  expect(removed.topics).toHaveLength(3);
  const sources = await (await get("/api/notifications/sources")).json();
  expect(sources).not.toContainEqual(
    expect.objectContaining({ id: "topic:radarr" }),
  );
  expect((await test("radarr")).status).toBe(404);
});

test("a browser gets a name that people recognise, and only its own push service", async () => {
  const curve = createECDH("prime256v1");
  const subscription = {
    endpoint: "https://fcm.googleapis.com/fcm/send/test",
    keys: {
      p256dh: curve.generateKeys("base64url"),
      auth: randomBytes(16).toString("base64url"),
    },
  };
  const add = (subscription: unknown, more = {}) =>
    post(
      "/api/notifications/devices",
      { subscription, ...more },
      {
        "user-agent":
          "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Mobile Safari/537.36",
      },
    );
  const device = (await (await add(subscription)).json()) as PushDevice;
  expect(device).toMatchObject({ name: "Chrome on Android", push: true });
  const elsewhere = { ...subscription, endpoint: "https://192.0.2.1/" };
  expect((await add(elsewhere)).status).toBe(400);
  expect((await add({ endpoint: subscription.endpoint })).status).toBe(400);
  expect((await add(subscription, { name: " " })).status).toBe(400);

  const { id } = device;
  const path = "/api/notifications/devices";
  const renamed = await post(`${path}/change`, { id, name: "My phone" });
  expect(await renamed.json()).toEqual({ ...device, name: "My phone" });
  expect(await (await get(path)).text()).not.toContain("googleapis");
  expect((await post(`${path}/remove`, { id })).status).toBe(204);
  expect(await (await get(path)).json()).toEqual([]);
  expect((await post(`${path}/test`, { id })).status).toBe(404);
});
