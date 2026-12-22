import { expect, test } from "bun:test";
import { komodoDriver } from "./index.ts";

/** What the driver reports first when the server at KOMODO_URL answers everything like this. */
async function firstReport(answer: () => Response) {
  using server = Bun.serve({ port: 0, fetch: answer });
  const stop = new AbortController();
  const { promise, resolve } = Promise.withResolvers<unknown>();
  const run = komodoDriver({
    url: server.url.href,
    key: "K_1",
    secret: "S_1",
    machines: [],
  }).run(resolve, stop.signal);
  const update = await promise;
  stop.abort();
  await run;
  return update;
}

const failed = (problem: string) => ({
  connection: { state: "failed", problem: expect.stringContaining(problem) },
});

test("an old Komodo is named as the problem", async () => {
  expect(await firstReport(() => Response.json({ version: "2.0.0" }))) //
    .toEqual(failed("Komodo 2.0.0 is too old"));
  // Komodo 1 has other addresses for its requests.
  expect(await firstReport(() => new Response("", { status: 404 }))) //
    .toEqual(failed("There is no Komodo 2.3 or later at this address."));
});

test("a login page in front of Komodo isn't taken for a wrong key", async () => {
  expect(
    await firstReport(() => new Response("Log in", { status: 403 })),
  ).toEqual(failed("Something in front of Komodo asks for a login."));
  expect(
    await firstReport(() =>
      Response.json({ error: "Invalid", trace: [] }, { status: 401 }),
    ),
  ).toEqual(failed("Komodo doesn't accept the key."));
});
