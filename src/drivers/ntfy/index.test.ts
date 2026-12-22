import type { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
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
  const run = ntfyDriver({
    url: server.url.href,
    token: "tk_1",
    topics: ["homelab"],
    database,
    deliver: () => {},
  }).run(({ connection }) => {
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
  ).toStartWith("Couldn't reach ntfy.");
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
  const run = ntfyDriver({
    url: server.url.href,
    token: "tk_1",
    topics: ["homelab"],
    database,
    deliver: () => {
      tried.push("message");
      database.run("INSERT INTO saved VALUES (?)", ["x".repeat(100_000)]);
      arrived.resolve();
    },
  }).run(({ connection }) => {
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
