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
