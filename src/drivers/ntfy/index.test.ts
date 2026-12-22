import { expect, test } from "bun:test";
import { openTestDatabase } from "../../core/test-database.ts";
import { ntfyDriver } from "./index.ts";

test("a proxy that finds no ntfy behind it isn't taken for ntfy", async () => {
  using server = Bun.serve({
    port: 0,
    fetch: () => new Response("Bad gateway", { status: 502 }),
  });
  const stop = new AbortController();
  const { promise, resolve } = Promise.withResolvers<unknown>();
  const run = ntfyDriver({
    url: server.url.href,
    token: "tk_1",
    topics: ["homelab"],
    database: openTestDatabase(),
    deliver: () => {},
  }).run(resolve, stop.signal);
  expect(await promise).toEqual({
    connection: {
      state: "failed",
      problem: expect.stringContaining("Couldn't reach ntfy."),
    },
  });
  stop.abort();
  await run;
});
