// Runs against a real ntfy in Docker, also for each pull request: NTFY_TEST=1 bun test src/drivers/ntfy
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { $ } from "bun";
import { openTestDatabase } from "../../core/test-database.ts";
import type {
  DriverUpdate,
  TopicEvent,
  TopicsDriver,
} from "../../core/drivers.ts";
import { ntfyDriver } from "./index.ts";

const image =
  "binwiederhier/ntfy:v2.38.3@sha256:874299b207a9815e7a0cf551b3a094241db7604fa2d274bbd86f569154b6ea51";
const container = `snakeden-ntfy-test-${process.pid}`;
const readToken = `tk_${"reader".padEnd(29, "0")}`;
const writeToken = `tk_${"writer".padEnd(29, "0")}`;
let url = "";

async function waitFor(what: string, check: () => unknown, ms = 15_000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > end) throw new Error(`Still waiting until ${what}.`);
    await Bun.sleep(50);
  }
}

async function startNtfy() {
  await $`docker start ${container}`.quiet();
  await waitFor("ntfy answers", () =>
    fetch(`${url}/v1/health`).then(
      ({ ok }) => ok,
      () => false,
    ),
  );
}

async function send(path: string, init: RequestInit = {}) {
  const response = await fetch(`${url}/${path}`, {
    method: "POST",
    ...init,
    headers: { ...init.headers, Authorization: `Bearer ${writeToken}` },
  });
  if (!response.ok) throw new Error(await response.text());
  return (await response.json()) as { id: string };
}

/** A den with only this driver. It keeps its database when it stops and starts again. */
function den(topics: string[], database = openTestDatabase()) {
  const events: TopicEvent[] = [];
  const updates: DriverUpdate[] = [];
  let stopping = new AbortController();
  let running: Promise<void> | undefined;
  let driver: TopicsDriver;
  return {
    driver: () => driver,
    refused: () => driver.refused().map(({ topic }) => topic),
    events,
    updates,
    texts: () =>
      events.map((event) =>
        event.kind === "message" ? event.message.text : event.kind,
      ),
    start(token = readToken) {
      stopping = new AbortController();
      updates.length = 0;
      driver = ntfyDriver({
        url,
        token,
        database,
        deliver: (event) => events.push(event),
        lookAgainMs: 500,
      });
      driver.follow(topics);
      running = driver.run((update) => updates.push(update), stopping.signal);
      return waitFor("the driver connects or fails", () =>
        updates.some(({ connection }) => connection),
      );
    },
    async stop() {
      stopping.abort();
      await running;
    },
  };
}

describe.skipIf(!process.env.NTFY_TEST)("a real ntfy", () => {
  beforeAll(async () => {
    const hash = await Bun.password.hash("only for this test", "bcrypt");
    const user = hash.replace(/^\$2[bxy]\$/, "$2a$");
    // A fixed port, because Docker would choose a new one with every start.
    const probe = Bun.serve({ port: 0, fetch: () => new Response() });
    const { port } = probe;
    await probe.stop(true);
    url = `http://127.0.0.1:${port}`;
    const environment = {
      NTFY_BASE_URL: "http://ntfy.example.com",
      NTFY_CACHE_FILE: "/tmp/cache.db",
      NTFY_AUTH_FILE: "/tmp/user.db",
      NTFY_AUTH_DEFAULT_ACCESS: "deny-all",
      NTFY_AUTH_USERS: `reader:${user}:user,writer:${user}:user`,
      NTFY_AUTH_ACCESS:
        "reader:backups:ro,reader:alerts:ro,reader:many-*:ro,writer:*:rw",
      NTFY_AUTH_TOKENS: `reader:${readToken},writer:${writeToken}`,
    };
    const variables = Object.entries(environment).flatMap(([name, value]) => [
      "-e",
      `${name}=${value}`,
    ]);
    await $`docker create --name ${container} -p 127.0.0.1:${port}:80 ${variables} ${image} serve`.quiet();
    await startNtfy();
  }, 60_000);

  afterAll(async () => {
    await $`docker rm -f -v ${container}`.quiet();
  });

  test("history isn't news, and everything after it arrives with its details", async () => {
    await send("backups", { body: "From before" });
    await Bun.sleep(1100);
    const one = den(["backups", "alerts"]);
    await one.start();
    await send("alerts", {
      body: "Disk 3 has errors",
      headers: {
        Title: "Pool needs you",
        Priority: "5",
        Tags: "warning,nas",
        Click: "https://example.com/pool",
        Actions:
          "view, Open pool, https://example.com/a; http, Restart, https://example.com/b",
        Attach: "https://example.com/log.txt",
        Icon: "https://example.com/icon.png",
      },
    });
    await send("backups", {
      body: "**Done** in `3 min`",
      headers: { Markdown: "yes", Priority: "2" },
    });
    await waitFor("all arrive", () => one.events.length === 3);
    await one.stop();

    expect(one.events[0]).toMatchObject({ kind: "message", old: true });
    expect(one.events[1]).toMatchObject({
      kind: "message",
      topic: "alerts",
      message: {
        level: "critical",
        silent: false,
        title: "⚠️ Pool needs you",
        text: "Disk 3 has errors",
        tags: ["nas"],
        url: "https://example.com/pool",
        links: [{ label: "Open pool", url: "https://example.com/a" }],
        attachment: { label: "log.txt", url: "https://example.com/log.txt" },
        icon: "https://example.com/icon.png",
      },
    });
    expect(one.events[1]).not.toHaveProperty("old");
    expect(one.events[2]).toMatchObject({
      message: { level: "info", silent: true, text: "Done in 3 min" },
    });
  }, 30_000);

  test("after downtime of the den or of ntfy, nothing is missing and nothing repeats", async () => {
    const one = den(["alerts", "backups"]);
    await one.start();
    one.events.length = 0;
    await send("alerts", { body: "1" });
    await send("backups", { body: "2" });
    await waitFor("two arrive", () => one.events.length === 2);
    await one.stop();

    for (const text of ["3", "4", "5"]) {
      await send(text === "4" ? "backups" : "alerts", { body: text });
    }
    await one.start();
    await send("alerts", { body: "6" });
    await waitFor("four more arrive", () => one.events.length === 6);

    await $`docker stop -t 1 ${container}`.quiet();
    await waitFor("the driver notices", () =>
      one.updates.some(({ connection }) => connection?.state === "failed"),
    );
    expect(one.updates.at(-1)?.connection?.problem).toContain("ntfy");
    await startNtfy();
    await send("backups", { body: "7" });
    await waitFor("the last arrives", () => one.texts().includes("7"), 30_000);
    // Repeats would come with the messages that are already here.
    await Bun.sleep(500);
    await one.stop();
    // ntfy sorts by whole seconds, so messages of two topics can trade places.
    expect(one.texts().toSorted()).toEqual(["1", "2", "3", "4", "5", "6", "7"]);
  }, 60_000);

  test("updates, clears and deletes name the message that they belong to", async () => {
    const one = den(["alerts"]);
    await one.start();
    one.events.length = 0;
    const { id } = await send("alerts", { body: "Copying" });
    await send(`alerts/${id}`, { body: "Copied" });
    await send(`alerts/${id}/clear`, { method: "PUT" });
    await send(`alerts/${id}`, { method: "DELETE" });
    await waitFor("all arrive", () => one.events.length === 4);
    await one.stop();
    expect(one.events.map((event) => event.id)).toEqual([id, id, id, id]);
    expect(one.texts()).toEqual(["Copying", "Copied", "read", "deleted"]);
  }, 30_000);

  test("a wrong token says what to do", async () => {
    const wrong = den(["alerts"]);
    await wrong.start(`tk_${"wrong".padEnd(29, "0")}`);
    expect(wrong.updates[0]?.connection).toMatchObject({ state: "failed" });
    expect(wrong.updates[0]?.connection?.problem).toContain("NTFY_TOKEN");
    await expect(wrong.driver().checkTopic("alerts")).rejects.toThrow(
      /NTFY_TOKEN/,
    );
    await wrong.stop();
  }, 30_000);

  test("a topic without access is left out until ntfy allows it, and then nothing is missing", async () => {
    const one = den(["alerts", "private"]);
    await one.start();
    await waitFor("the others are followed", () =>
      one.updates.some(({ connection }) => connection?.state === "connected"),
    );
    expect(one.refused()).toEqual(["private"]);
    one.events.length = 0;
    await send("alerts", { body: "still here" });
    await waitFor("it arrives", () => one.texts().includes("still here"));

    await $`docker exec ${container} ntfy access reader private read-only`.quiet();
    await waitFor("the topic is back", () => one.refused().length === 0);
    await waitFor("it says that it's news", async () => {
      await send("private", { body: "now" });
      await Bun.sleep(200);
      return one.texts().includes("now");
    });
    await one.stop();
  }, 60_000);

  test("a topic is added while the den runs, and names that ntfy can't have are refused", async () => {
    await send("backups", { body: "earlier" });
    await Bun.sleep(1100);
    const one = den([]);
    await one.start();
    await one.driver().checkTopic("backups");
    for (const [name, words] of [
      ["secret", "can't read secret"],
      ["docs", "needs the name docs"],
      ["app", "needs the name app"],
      ["two words", "up to 64 letters"],
    ] as const) {
      await expect(one.driver().checkTopic(name)).rejects.toThrow(words);
    }
    one.driver().follow(["backups"]);
    await waitFor("the messages from before arrive", () =>
      one.texts().includes("earlier"),
    );
    expect(one.events.every((event) => "old" in event)).toBe(true);
    await send("backups", { body: "later" });
    await waitFor("news arrives", () => one.texts().includes("later"));
    expect(one.events.at(-1)).not.toHaveProperty("old");
    await one.stop();
  }, 30_000);

  test("names that ntfy can't have don't silence the others", async () => {
    const names = ["my topic", "app", "alerts", "docs", "über"];
    const one = den(names);
    await one.start();
    await waitFor("the rest is followed", () =>
      one.updates.some(({ connection }) => connection?.state === "connected"),
    );
    await send("alerts", { body: "through" });
    await waitFor("it arrives", () => one.texts().includes("through"));
    expect(one.refused().toSorted()).toEqual(
      names.filter((name) => name !== "alerts").toSorted(),
    );
    await one.stop();
  }, 30_000);

  test("one refused topic among many stays below the limit of ntfy", async () => {
    // Without a restart, the requests of the other tests would count too.
    await $`docker stop -t 1 ${container}`.quiet();
    await startNtfy();
    const many = Array.from({ length: 70 }, (_, i) => `many-${i}`);
    const one = den([...many, "private-one"]);
    await one.start();
    expect(one.updates.at(-1)?.connection).toMatchObject({
      state: "connected",
    });
    expect(one.refused()).toEqual(["private-one"]);
    one.driver().follow([...many, "private-one", "alerts"]);
    await Bun.sleep(300);
    await send("alerts", { body: "after a change" });
    await waitFor("it arrives", () => one.texts().includes("after a change"));
    await one.stop();
  }, 60_000);

  test("the last topic is forgotten when it's removed", async () => {
    const one = den(["alerts"]);
    await one.start();
    one.driver().follow([]);
    await Bun.sleep(1100);
    await send("alerts", { body: "while removed" });
    await Bun.sleep(1100);
    one.driver().follow(["alerts"]);
    await waitFor("it arrives", () => one.texts().includes("while removed"));
    expect(
      one.events.find(
        (event) =>
          event.kind === "message" && event.message.text === "while removed",
      ),
    ).toMatchObject({ old: true });
    await one.stop();
  }, 30_000);

  test("a test message is only sent where the token may write", async () => {
    const reader = den(["alerts"]);
    await reader.start();
    expect(await reader.driver().sendTest("alerts")).toBe(false);
    await reader.stop();
    const writer = den(["alerts"]);
    await writer.start(writeToken);
    expect(await writer.driver().sendTest("alerts")).toBe(true);
    await waitFor("it arrives", () =>
      writer.texts().includes("Messages on alerts reach SnakeDen."),
    );
    await writer.stop();
  }, 30_000);
});
