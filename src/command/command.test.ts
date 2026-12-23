import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connectSystems } from "../drivers/index.ts";
import { readSettings } from "../core/settings.ts";
import { hashOf, type KeyRights, newKey } from "../core/key-text.ts";
import { start } from "../start.ts";
import { DenClient } from "./den-client.ts";
import { runCommand } from "./index.ts";
import { logIn } from "./login.ts";
import { Logins } from "./logins.ts";
import type { Terminal } from "./options.ts";
import { harmless } from "./terminal.ts";

const password = "a long password";
const folder = mkdtempSync(join(tmpdir(), "command-"));
let den: ReturnType<typeof start>;
let origin: string;
let cookie: string;
beforeAll(async () => {
  const free = Bun.serve({ port: 0, fetch: () => new Response() });
  const { port } = free;
  await free.stop(true);
  origin = `http://localhost:${port}`;
  const settings = readSettings({
    ...{ DEN_URL: origin, DEN_PASSWORD: password, PORT: String(port) },
    ...{ DEN_SESSION_KEY: "k".repeat(32), SAMPLE: "homelab" },
    DEN_DATA: join(folder, "den"),
  });
  den = start(
    settings,
    (database, receive) => connectSystems(settings, database, receive),
    {},
    { programs: join(import.meta.dir, "../agent") },
  );
  const login = await ask("/api/login", { password });
  cookie = login.headers.get("set-cookie")!.split(";")[0]!;
});
afterAll(async () => {
  await den.stop();
  rmSync(folder, { recursive: true, force: true });
});

/** As the browser of the person does it. */
const ask = (path: string, body: unknown) =>
  fetch(origin + path, {
    method: "POST",
    headers: { origin, ...(cookie && { cookie }) },
    body: JSON.stringify(body),
  });

function terminal(agrees?: boolean) {
  const said = { out: [] as string[], error: [] as string[] };
  const questions: string[] = [];
  const real: Terminal = {
    out: (text) => void said.out.push(text),
    error: (text) => void said.error.push(text),
    async ask(question) {
      questions.push(question);
      return agrees;
    },
  };
  return { ...said, questions, real };
}

/** A computer that has logged in. */
async function computer(rights: KeyRights, name = `Laptop that can ${rights}`) {
  const path = join(folder, crypto.randomUUID(), "logins.json");
  const logins = new Logins(path);
  const { real, out, error } = terminal();
  const done = logIn({ logins, terminal: real, json: false }, origin, name, 5);
  let code: string | undefined;
  while (!code) {
    await Bun.sleep(5);
    code = /code=(\S+)/.exec(error.join())?.[1];
  }
  const found = await ask("/api/keys/find", { code });
  expect(await found.json()).toMatchObject({ name, code });
  await ask("/api/keys/allow", { code, rights });
  expect(await done).toBe(0);
  expect(out.join()).toStartWith("Logged in.");

  const run = async (args: string[], agrees?: boolean) => {
    const { real, out, error, questions } = terminal(agrees);
    const code = await runCommand(args, real, logins);
    return { code, out: out.join("\n"), error: error.join("\n"), questions };
  };
  return { path, logins, run, key: logins.list()[0]!.key };
}
const json = (text: string) => JSON.parse(text);

test("looks at everything, and changes nothing", async () => {
  const { path, run } = await computer("look");
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(statSync(join(path, "..")).mode & 0o777).toBe(0o700);

  const status = await run(["status"]);
  expect(status).toMatchObject({ code: 0 });
  expect(status.out).toContain("can only look");
  expect(status.out).toContain("Workshop server is offline");
  const apps = json((await run(["apps", "home-server", "--json"])).out);
  expect(apps[0]).toMatchObject({
    ...{ id: "home-server/jellyfin", machine: "home-server" },
    ...{ state: "running", busy: false, updateAvailable: true },
  });
  for (const command of [
    ...["machines", "apps", "vms", "jobs", "backups", "config", "activity"],
    ...["undo jellyfin", "restore immich"],
  ]) {
    const { code, out } = await run([...command.split(" "), "--json"]);
    expect([command, code]).toEqual([command, 0]);
    expect(json(out)).toBeArray();
    const words = await run(command.split(" "));
    expect([command, words.code]).toEqual([command, 0]);
    expect(words.out).not.toBeEmpty();
  }

  for (const command of [
    ...["restart grafana", "check", "vm start linux-test"],
    ...["undo jellyfin earlier-0 --yes", "backup home-server"],
  ]) {
    const { code } = await run(command.split(" "));
    expect([command, code]).toEqual([
      command,
      // This one asks for a target first.
      command.startsWith("backup") ? 2 : 4,
    ]);
  }
  const refused = await run(["restart", "grafana", "--json"]);
  expect(json(refused.out).problem).toStartWith("This computer can only look.");
}, 20_000);

test("makes changes, and the history says from where", async () => {
  const { run } = await computer("change", "Ed's laptop");
  const restart = await run(["restart", "grafana"]);
  expect(restart).toMatchObject({ code: 0, out: "Grafana restarted." });
  expect(restart.error).toContain("Stopping");
  const [last] = json((await run(["activity", "grafana", "--json"])).out);
  expect(last).toMatchObject({
    ...{ title: "Restart Grafana", status: "succeeded" },
    ...{ from: "Ed's laptop", automatic: false },
  });
  // One from the app has nobody.
  await ask("/api/apps/action", { id: "home-server/homebox", action: "stop" });
  const [other] = json((await run(["activity", "homebox", "--json"])).out);
  expect(other.title).toBe("Stop Homebox");
  expect(other).not.toHaveProperty("from");
}, 20_000);

test("the logs end, although the app goes on writing", async () => {
  const { run } = await computer("look");
  const { code, out } = await run(["logs", "jellyfin", "-n", "2", "--json"]);
  expect(code).toBe(0);
  expect(out.split("\n")).toHaveLength(2);
  const one = await run(["logs", "immich", "database", "-n", "1", "--json"]);
  expect(json(one.out)).toMatchObject({ service: "database" });
}, 20_000);

test("asks before something gets lost", async () => {
  const { run } = await computer("change");
  const command = ["undo", "navidrome", "earlier-0"];
  const script = await run(command);
  expect(script.code).toBe(2);
  expect(script.error).toContain("Add --yes");
  const no = await run(command, false);
  expect(no).toMatchObject({ code: 1, error: "Nothing has changed." });
  expect(no.questions[0]).toStartWith("Take Navidrome back to how it was");
  const yes = await run([...command, "--yes", "--json"]);
  expect(yes.questions).toEqual([]);
  expect(json(yes.out)).toMatchObject({ action: "undo", status: "succeeded" });
}, 20_000);

test("a key only opens what it's for", async () => {
  const { key } = await computer("change");
  const send = (path: string, options: RequestInit = {}) =>
    fetch(origin + path, {
      ...options,
      headers: { authorization: `Bearer ${key}`, ...options.headers },
    }).then(({ status }) => status);
  expect(await send("/api/operations")).toBe(200);
  // The session of a browser doesn't add to it.
  expect(await send("/api/keys", { headers: { cookie } })).toBe(403);
  for (const path of ["/api/keys/allow", "/api/logout", "/api/profile"]) {
    const headers = { origin };
    expect(await send(path, { method: "POST", headers })).toBe(403);
  }
  // The page of another site can't use it either.
  const headers = { origin: "https://evil.example.com" };
  const method = "POST";
  expect(await send("/api/apps/action", { method, headers })).toBe(403);
  expect(
    await send("/api/events", { headers: { "sec-fetch-site": "cross-site" } }),
  ).toBe(403);
});

test("without its key, a computer is out at once, also in the middle of a stream", async () => {
  const { run, key, logins } = await computer("look", "Lost laptop");
  const client = new DenClient(origin, key);
  let isOpen = false;
  const watching = client.watch((state) => {
    isOpen ||= state.apps !== undefined;
    return undefined;
  }, new AbortController().signal);
  while (!isOpen) await Bun.sleep(5);
  const list = await fetch(`${origin}/api/keys`, { headers: { cookie } });
  const { keys } = (await list.json()) as {
    keys: { id: string; name: string }[];
  };
  const { id } = keys.find(({ name }) => name === "Lost laptop")!;
  await ask("/api/keys/remove", { id });
  expect(await watching).toBeUndefined();
  const after = await run(["apps"]);
  expect(after.code).toBe(4);
  expect(after.error).toContain(`snakeden login ${origin}`);

  await run(["logout"]);
  expect(logins.list()).toEqual([]);
  expect((await run(["apps"])).code).toBe(4);
});

test("logging out takes the key out of the den", async () => {
  const { run, key } = await computer("look");
  expect(await run(["logout"])).toMatchObject({ code: 0 });
  const answer = await new DenClient(origin, key).get("/api/keys/own");
  expect(answer).toEqual({ state: "unknown" });
});

test("nobody gets a key with a code alone", async () => {
  const hash = hashOf(newKey());
  const asked = await ask("/api/keys/ask", { name: "x", hash });
  const { code } = (await asked.json()) as { code: string };
  // Without a login, a code opens nothing.
  for (const path of ["find", "allow", "refuse", "remove"]) {
    const response = await fetch(`${origin}/api/keys/${path}`, {
      ...{ method: "POST", headers: { origin } },
      body: JSON.stringify({ code, rights: "change" }),
    });
    expect(response.status).toBe(401);
  }
});

test("a den that doesn't answer has an exit code of its own", async () => {
  const path = join(folder, "away", "logins.json");
  const logins = new Logins(path);
  logins.add({ address: "http://localhost:9", key: newKey() });
  const { real, out } = terminal();
  expect(await runCommand(["apps", "--json"], real, logins)).toBe(3);
  expect(json(out[0]!).problem).toContain("doesn't answer");
});

test("the key goes to no other address", async () => {
  const seen: (string | null)[] = [];
  const other = Bun.serve({
    port: 0,
    fetch(request) {
      seen.push(request.headers.get("authorization"));
      return new Response();
    },
  });
  const wrong = Bun.serve({
    port: 0,
    fetch: () => Response.redirect(other.url.href),
  });
  const client = new DenClient(wrong.url.origin, newKey());
  await expect(client.get("/api/operations")).rejects.toThrow("isn't SnakeDen");
  expect(seen).toEqual([]);
  await other.stop(true);
  await wrong.stop(true);
});

test("a wrong command says how it's meant", async () => {
  const { run } = await computer("look");
  for (const [command, says] of [
    ["restart", "Usage: snakeden restart <app>"],
    ["nothing", "There is no command nothing."],
    ["logs jellyfin -n many", "-n takes a number"],
    ["apps --wrong", "Usage: snakeden apps [machine]"],
    ["vm break x", "Usage: snakeden vm <start|stop|restart> <vm>"],
  ] as const) {
    const { code, error } = await run(command.split(" "));
    expect(code).toBe(2);
    expect(error).toContain(says);
  }
  expect((await run(["apps", "nowhere"])).code).toBe(1);
  expect((await run(["restart", "nothing"])).error).toContain(
    '"snakeden apps" lists them',
  );
  const help = await run(["--help"]);
  expect(help.code).toBe(0);
  for (const [, name] of help.out.matchAll(/^ {2}([a-z]+) /gm)) {
    const { code, out } = await run([name!, "--help"]);
    expect(code).toBe(0);
    expect(out).toStartWith(`Usage: snakeden ${name}`);
  }
});

test("the den hands out the script with its own address", async () => {
  const script = await fetch(`${origin}/command/install.sh`);
  expect(await script.text()).toContain(`\naddress=${origin}\n`);
  // The sources have no programs, and no page of the app may take their place.
  expect((await fetch(`${origin}/command/x64.gz`)).status).toBe(404);
  expect((await fetch(`${origin}/command/other`)).status).toBe(404);
});

test("an app can't do anything to the terminal", () => {
  expect(
    harmless("\x1b[31mred\x1b[0m \x1b]52;c;aGk=\x07a\x9b2Jb\r\tc\nd\x07"),
  ).toBe("red ab\tc\nd");
});
