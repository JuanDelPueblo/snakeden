import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Settings, readSettings } from "./core/settings.ts";
import type { DenState, LogLine, Operation } from "./core/types.ts";
import { builtApp } from "./core/web-files.ts";
import { sampleHomelab } from "./drivers/sample/index.ts";
import { start } from "./start.ts";

const origin = "https://den.example.com";
const password = "a long password";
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
      DEN_SESSION_KEY: "k".repeat(32),
      SAMPLE: "homelab",
      DEN_DATA: join(folder, "data"),
    }),
    port: 0,
  };
  den = start(
    settings,
    () => sampleHomelab("homelab", 0.01),
    await builtApp(join(folder, "web")),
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
  // The browser adds the cookie there, and a log makes the den ask Komodo every two seconds.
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

test("every address shows the app, except unknown requests and old scripts", async () => {
  const page = await get("/apps/home-server/jellyfin", {});
  expect(await page.text()).toContain("<title>SnakeDen");
  const policy = page.headers.get("content-security-policy")!;
  expect(policy).toContain("script-src 'self';");
  expect(policy).toContain("frame-ancestors 'none'");

  const script = await get("/assets/a-1.js", {});
  expect(script.headers.get("cache-control")).toContain("immutable");
  const old = await get("/assets/a-0.js", { "sec-fetch-dest": "script" });
  expect(old.status).toBe(404);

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

test("config changes from another commit than the person saw aren't applied", async () => {
  const response = await post("/api/config/apply", {
    id: "homelab-config",
    commit: "0000000",
  });
  const { id } = (await response.json()) as Operation;
  const state = await until(({ operations = [] }) =>
    operations.some((one) => one.id === id && one.status !== "running"),
  );
  expect(state.operations.find((one) => one.id === id)).toMatchObject({
    status: "failed",
    problem: "Git has newer changes. Look at them and apply again.",
  });
  expect(state.configSources[0]?.changes).not.toEqual([]);
});

test("virtual machines, automations and config changes reach their driver", async () => {
  const { configSources } = await until((state) =>
    Boolean(state.configSources?.length),
  );
  const commit = configSources[0]?.commit?.id;
  const requests = [
    post("/api/vms/action", { id: "home-server/debian-test", action: "start" }),
    post("/api/automations/run", { id: "clean-up-images" }),
    post("/api/config/apply", { id: "homelab-config", commit }),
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
  expect(automation!.problem).toContain("Workshop server is offline");
  expect(config!.status).toBe("succeeded");
  expect(state.configSources[0]?.changes).toEqual([]);
  expect(state.vms.find(({ name }) => name === "Debian test")?.state).toBe(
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
  expect(response.headers.getSetCookie().length).toBeGreaterThan(0);
  for (const value of response.headers.getSetCookie()) {
    expect(value).toContain("snakeden_session=; Max-Age=0");
  }
});
