import type { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import type { DriverUpdate } from "../../core/drivers.ts";
import { openTestDatabase } from "../../core/test-database.ts";
import { ntfyDriver } from "./index.ts";

/** What the driver says is wrong when the server at NTFY_URL answers like this. */
async function problemWith(
  answer: () => Response,
  database: Database = openTestDatabase(),
): Promise<string> {
  using server = Bun.serve({ port: 0, fetch: answer });
  const stop = new AbortController();
  const { promise, resolve } = Promise.withResolvers<string>();
  const driver = ntfyDriver({
    url: server.url.href,
    token: "tk_1",
    database,
    deliver: () => {},
  });
  driver.follow(["homelab"]);
  const run = driver.run(({ connection }) => {
    if (connection?.problem) resolve(connection.problem);
  }, stop.signal);
  const problem = await promise;
  stop.abort();
  await run;
  return problem;
}

test("a proxy that finds no ntfy behind it isn't taken for ntfy", async () => {
  expect(
    await problemWith(() => new Response("Bad gateway", { status: 502 })),
  ).toBe("ntfy doesn't answer.");
});

test("a full disk isn't blamed on ntfy", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  const database = openTestDatabase();
  database.run("PRAGMA max_page_count = 1");
  const messages = Array.from({ length: 200 }, (_, i) => ({
    id: `message-${i}`,
    time: 1_700_000_000 + i,
    expires: 1_700_040_000,
    event: i === 0 ? "open" : "message",
    topic: "homelab",
    message: "Hello",
  }));
  expect(
    await problemWith(
      () =>
        new Response(
          messages.map((one) => `${JSON.stringify(one)}\n`).join(""),
        ),
      database,
    ),
  ).toContain("its disk is full");
  log.mockRestore();
});

test("a message that didn't fit on a full disk arrives when there is space again", async () => {
  const log = spyOn(console, "error").mockImplementation(() => {});
  const database = openTestDatabase();
  database.run("CREATE TABLE saved (text TEXT)");
  const { page_count } = database.query("PRAGMA page_count").get() as {
    page_count: number;
  };
  // The id alone still fits into a page that has room, but not the message itself.
  database.run(`PRAGMA max_page_count = ${page_count}`);
  const messages = ["open", "message"].map((event) => ({
    id: event,
    time: 1_700_000_000,
    expires: 1_700_040_000,
    event,
    topic: "homelab",
    message: "The backup failed",
  }));
  using server = Bun.serve({
    port: 0,
    fetch: () =>
      new Response(messages.map((one) => `${JSON.stringify(one)}\n`).join("")),
  });
  const stop = new AbortController();
  const tried: string[] = [];
  const arrived = Promise.withResolvers<void>();
  const driver = ntfyDriver({
    url: server.url.href,
    token: "tk_1",
    database,
    deliver: () => {
      tried.push("message");
      database.run("INSERT INTO saved VALUES (?)", ["x".repeat(100_000)]);
      arrived.resolve();
    },
  });
  driver.follow(["homelab"]);
  const run = driver.run(({ connection }) => {
    if (connection?.state !== "failed") return;
    tried.push(connection.problem ?? "");
    database.run("PRAGMA max_page_count = 10000");
  }, stop.signal);
  await Promise.race([arrived.promise, Bun.sleep(4000)]);
  stop.abort();
  await run;
  expect(tried).toEqual([
    "message",
    expect.stringContaining("its disk is full"),
    "message",
  ]);
  expect(database.query("SELECT count(*) AS n FROM saved").get()).toEqual({
    n: 1,
  });
  log.mockRestore();
});

/** As much of ntfy as a den needs, with one reader and topics that it may not read. */
function pretendNtfy() {
  const forbidden = new Set<string>();
  const messages: { id: string; topic: string; time: number }[] = [];
  const open = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const asked: string[] = [];
  let count = 0;
  /** How many requests it still allows. */
  const limit = { left: Number.POSITIVE_INFINITY };
  const line = (value: object) =>
    new TextEncoder().encode(`${JSON.stringify(value)}\n`);
  const lineOf = (one: { id: string; topic: string; time: number }) =>
    line({ ...one, event: "message", expires: 1_900_000_000, message: one.id });
  const refuse = (status: number) => Response.json({}, { status });
  const server = Bun.serve({
    port: 0,
    idleTimeout: 0,
    fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      if (request.headers.get("authorization") !== "Bearer tk_1") {
        return refuse(401);
      }
      if (limit.left-- <= 0) return refuse(429);
      const [names = "", what] = pathname.slice(1).split("/");
      if (names === "v1") return Response.json({ healthy: true });
      const topics = names.split(",");
      asked.push(`${names}/${what ?? ""}`);
      if (topics.includes("app")) return refuse(400);
      if (topics.includes("docs") || names.includes("%")) return refuse(404);
      if (topics.some((topic) => forbidden.has(topic))) return refuse(403);
      if (what === "auth") return Response.json({ success: true });
      const since = searchParams.get("since");
      let mine: ReadableStreamDefaultController<Uint8Array>;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            mine = controller;
            controller.enqueue(
              line({ event: "open", id: "open", time: ntfy.now }),
            );
            const from = messages.findIndex(({ id }) => id === since) + 1;
            for (const one of messages.slice(from)) {
              if (topics.includes(one.topic)) controller.enqueue(lineOf(one));
            }
            controller.enqueue(line({ event: "keepalive", id: "alive" }));
            open.add(controller);
            Object.assign(controller, { topics });
          },
          cancel: () => void open.delete(mine),
        }),
      );
    },
  });
  const ntfy = {
    /** Its clock, in seconds. */
    now: 1000,
    ...{ url: server.url.href, forbidden, asked, limit },
    send(topic: string, time: number) {
      const one = { id: `${topic}-${++count}`, topic, time };
      messages.push(one);
      for (const controller of open) {
        const { topics } = controller as unknown as { topics: string[] };
        if (topics.includes(topic)) controller.enqueue(lineOf(one));
      }
      return one.id;
    },
    [Symbol.dispose]: () => void server.stop(true),
  };
  return ntfy;
}

/** Runs the driver until the test ends. */
function runDriver(
  url: string,
  topics: string[],
  token = "tk_1",
  lookAgainMs = 50,
  pause?: (ms: number) => Promise<unknown>,
) {
  const arrived: { id: string; old?: boolean }[] = [];
  const updates: DriverUpdate[] = [];
  const stop = new AbortController();
  const driver = ntfyDriver({
    ...{ url, token, database: openTestDatabase() },
    ...{ lookAgainMs, pause },
    deliver: ({ id, ...event }) =>
      arrived.push({ id, ...("old" in event && { old: event.old }) }),
  });
  driver.follow(topics);
  const run = driver.run((update) => updates.push(update), stop.signal);
  return {
    ...{ driver, arrived },
    ids: () => arrived.map(({ id }) => id),
    refused: () => driver.refused().map(({ topic }) => topic),
    connection: () =>
      updates.findLast(({ connection }) => connection)?.connection,
    alerts: () =>
      updates.findLast(({ alerts }) => alerts)?.alerts?.map(({ id }) => id),
    async [Symbol.asyncDispose]() {
      stop.abort();
      await run;
    },
  };
}

async function until(check: () => unknown) {
  const end = Date.now() + 4000;
  while (!check()) {
    if (Date.now() > end) throw new Error(`Never: ${check}`);
    await Bun.sleep(5);
  }
}

test("a topic that isn't allowed doesn't silence the others, and catches up when it is", async () => {
  using ntfy = pretendNtfy();
  await using den = runDriver(ntfy.url, ["alerts", "backups"]);
  await until(() => den.connection()?.state === "connected");
  const first = [ntfy.send("alerts", 1001), ntfy.send("backups", 1002)];
  await until(() => den.arrived.length === 2);

  ntfy.forbidden.add("backups");
  // Somebody adds a topic, which makes a new connection.
  den.driver.follow(["alerts", "backups", "cameras"]);
  await until(() => den.refused().length === 1);
  expect(den.driver.refused()).toEqual([
    { topic: "backups", problem: expect.stringContaining("can't read") },
  ]);
  await until(() => den.alerts()?.length === 1);
  expect(den.alerts()).toEqual(["ntfy:backups"]);
  const missed = ntfy.send("backups", 1100);
  const others = [ntfy.send("alerts", 1300), ntfy.send("cameras", 1301)];
  await until(() => den.arrived.length === 4);
  expect(den.connection()?.state).toBe("connected");

  ntfy.forbidden.delete("backups");
  await until(() => den.ids().includes(missed));
  expect(den.ids().toSorted()).toEqual(
    [...first, ...others, missed].toSorted(),
  );
  // It's news, because the topic was followed before.
  expect(den.arrived.every(({ old }) => !old)).toBe(true);
  expect(den.refused()).toEqual([]);
  expect(den.alerts()).toEqual([]);
});

test("a topic is followed and left without a restart", async () => {
  using ntfy = pretendNtfy();
  const before = ntfy.send("cameras", 900);
  await using den = runDriver(ntfy.url, []);
  await until(() => den.connection()?.state === "connected");
  expect(ntfy.asked).toEqual([]);

  den.driver.follow(["cameras"]);
  await until(() => den.arrived.length === 1);
  expect(den.arrived).toEqual([{ id: before, old: true }]);
  const news = ntfy.send("cameras", 1001);
  await until(() => den.ids().includes(news));

  // Also when it's the last one. What comes meanwhile is no news when it's followed again.
  den.driver.follow([]);
  const meanwhile = ntfy.send("cameras", 1002);
  await Bun.sleep(100);
  expect(den.arrived).toHaveLength(2);
  // The clock of the pretended ntfy stands at 1000.
  ntfy.now = 1100;
  den.driver.follow(["cameras"]);
  await until(() => den.ids().includes(meanwhile));
  expect(den.arrived.at(-1)).toEqual({ id: meanwhile, old: true });
});

test("names that ntfy can't have don't silence the others", async () => {
  using ntfy = pretendNtfy();
  const names = ["my topic", "app", "alerts", "docs", "über", "x".repeat(65)];
  await using den = runDriver(ntfy.url, names);
  await until(() => den.connection()?.state === "connected");
  const news = ntfy.send("alerts", 1001);
  await until(() => den.ids().includes(news));
  expect(den.refused().toSorted()).toEqual(
    names.filter((name) => name !== "alerts").toSorted(),
  );
  for (const { problem } of den.driver.refused()) {
    expect(problem).toContain("Remove it");
  }
  // Nobody can allow a name, so nothing is asked about it again.
  const { length } = ntfy.asked;
  await Bun.sleep(200);
  expect(ntfy.asked).toHaveLength(length);
});

test("one refused topic among many costs only a few requests", async () => {
  using ntfy = pretendNtfy();
  const many = Array.from({ length: 100 }, (_, i) => `topic-${i}`);
  ntfy.forbidden.add("topic-66");
  // Longer than the test, so that only the search counts.
  await using den = runDriver(ntfy.url, many, "tk_1", 60_000);
  await until(() => den.connection()?.state === "connected");
  expect(den.refused()).toEqual(["topic-66"]);
  // At most two for each time that the list is halved.
  expect(ntfy.asked.length).toBeLessThan(17);

  // A change doesn't search again.
  const { length } = ntfy.asked;
  den.driver.follow([...many, "one-more"]);
  await until(() => ntfy.asked.length > length);
  await Bun.sleep(50);
  expect(ntfy.asked).toHaveLength(length + 1);
});

test("when ntfy wants a pause, the search goes on from where it was", async () => {
  using ntfy = pretendNtfy();
  const waits: number[] = [];
  const many = Array.from({ length: 64 }, (_, i) => `topic-${i}`);
  ntfy.forbidden.add("topic-63");
  ntfy.limit.left = 4;
  await using den = runDriver(ntfy.url, many, "tk_1", 60_000, (ms) => {
    waits.push(ms);
    return Bun.sleep(20);
  });
  await until(() => waits.length > 0);
  expect(den.connection()?.problem).toContain("too many requests");
  // Close to a minute, while ntfy gives one request back every five seconds.
  expect(waits[0]).toBeGreaterThan(40_000);
  ntfy.asked.length = 0;
  ntfy.limit.left = Number.POSITIVE_INFINITY;
  await until(() => den.connection()?.state === "connected");
  expect(den.refused()).toEqual(["topic-63"]);
  // The halves that were fine aren't asked about again.
  const auths = ntfy.asked.filter((one) => one.endsWith("/auth"));
  expect(auths.join().includes("topic-0,")).toBe(false);
});

test("a login in the address stays out of what the browser gets", async () => {
  using ntfy = pretendNtfy();
  const url = new URL(ntfy.url);
  url.username = "den";
  url.password = "only-a-test";
  await using den = runDriver(url.href, ["alerts"]);
  expect(den.driver.address).toBe(ntfy.url.replace(/\/$/, ""));
  await until(() => den.connection()?.state === "connected");
});

test("only the names that ntfy can have are asked about, and one that it can't have harms no other", async () => {
  using ntfy = pretendNtfy();
  await using den = runDriver(ntfy.url, ["alerts"]);
  await expect(den.driver.checkTopic("a topic/x")).rejects.toThrow(
    /up to 64 letters/,
  );
  expect(ntfy.asked.filter((one) => one.endsWith("/auth"))).toEqual([]);
  ntfy.forbidden.add("private");
  await expect(den.driver.checkTopic("private")).rejects.toThrow(
    /can't read private/,
  );
  for (const name of ["app", "docs"]) {
    await expect(den.driver.checkTopic(name)).rejects.toThrow(
      `ntfy needs the name ${name} for itself`,
    );
  }
  await den.driver.checkTopic("cameras");
});

test("what somebody waits for says when ntfy is away or refuses the token", async () => {
  using ntfy = pretendNtfy();
  await using wrong = runDriver(ntfy.url, ["alerts"], "tk_2");
  await expect(wrong.driver.checkTopic("alerts")).rejects.toThrow(/NTFY_TOKEN/);
  await expect(wrong.driver.sendTest("alerts")).rejects.toThrow(/NTFY_TOKEN/);
  await until(() => wrong.connection()?.state === "failed");
  expect(wrong.alerts()).toBeUndefined();

  using page = Bun.serve({
    port: 0,
    fetch: () =>
      new Response("<!doctype html>", {
        headers: { "content-type": "text/html" },
      }),
  });
  await using login = runDriver(page.url.href, ["alerts"]);
  await expect(login.driver.checkTopic("alerts")).rejects.toThrow(
    /Something else than ntfy/,
  );
  await until(() => login.connection()?.problem?.includes("Something else"));

  const { driver } = login;
  await page.stop(true);
  await expect(driver.checkTopic("alerts")).rejects.toThrow(
    /ntfy doesn't answer\. Check that ntfy runs/,
  );
});

test("somebody hears two weeks before the token ends", async () => {
  const day = 24 * 60 * 60;
  let expires = Math.floor(Date.now() / 1000) + 20 * day;
  using server = Bun.serve({
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname !== "/v1/account") {
        // The connection stays open, as the real one does.
        const open = { id: "1", time: 1_700_000_000, event: "open" };
        return new Response(
          new ReadableStream({
            start: (stream) =>
              stream.enqueue(`${JSON.stringify({ ...open, topic: "a" })}\n`),
          }),
        );
      }
      const tokens = [{ token: "tk_1", expires }];
      return Response.json({ username: "den", tokens });
    },
  });
  const heard = async () => {
    const stop = new AbortController();
    const all: DriverUpdate = {};
    const driver = ntfyDriver({
      ...{ url: server.url.href, token: "tk_1", database: openTestDatabase() },
      ...{ deliver() {}, lookAgainMs: 5 },
    });
    driver.follow(["a"]);
    const run = driver.run(
      (update) => void Object.assign(all, update),
      stop.signal,
    );
    const end = Date.now() + 4000;
    while (!all.connection?.tokens && Date.now() < end) await Bun.sleep(5);
    stop.abort();
    await run;
    return all;
  };
  const early = await heard();
  expect(early.connection?.tokens).toMatchObject([{ name: "NTFY_TOKEN" }]);
  expect(early.alerts).toEqual([]);
  expires -= 10 * day;
  expect((await heard()).alerts).toMatchObject([
    {
      ...{ id: "ntfy/token/NTFY_TOKEN", source: "ntfy", level: "warning" },
      title: expect.stringMatching(/^NTFY_TOKEN ends on /),
      text: "Create a new token in ntfy. Then open ntfy under Notifications in Settings to replace it.",
    },
  ]);
});
