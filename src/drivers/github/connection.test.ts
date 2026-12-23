import { afterEach, beforeEach, expect, test } from "bun:test";
import { connect } from "./api.ts";
import { githubDetails } from "./connection.ts";
import { fakeGithub, token } from "./fake-github.ts";

const repo = "example/config";
const next = "github_pat_the_next_one_for_tests";
const reader = "github_pat_for_the_machines_first";
let github: Awaited<ReturnType<typeof fakeGithub>>;
beforeEach(async () => {
  github = await fakeGithub(repo, { "home/films/compose.yaml": "" });
  github.allow(next, "write");
  github.allow(reader, "read");
});
afterEach(() => github.stop());

function start() {
  const { api, git } = github;
  const clientFor = (value: string) => connect(api, repo, value);
  const unsaved = new Map<string, string>();
  const client = clientFor(token);
  const forMachines = clientFor(reader);
  const details = githubDetails({
    ...{ repo, client, forMachines, unsaved, hosts: { api, git } },
    lookAtMachinesToken: async () => undefined,
    readSoon() {},
  });
  const attempt = (value = next) =>
    details.tryTokens!([{ name: "GITHUB_TOKEN", value }]).then(
      () => undefined,
      (error: unknown) => (error as Error).message,
    );
  return { details, client, unsaved, attempt };
}

test("a token isn't blamed when Git on GitHub doesn't answer", async () => {
  const { attempt, client } = start();
  github.intercept((request) =>
    request.endsWith("/info/refs")
      ? Promise.resolve(new Response("", { status: 502 }))
      : undefined,
  );
  expect(await attempt()).toBe(
    "GitHub answered with 502. Try again in a few minutes.",
  );
  expect(client.token()).toBe(token);
});

test("too many requests don't make a token useless", async () => {
  const { attempt, client, unsaved } = start();
  github.intercept((request) =>
    request === "GET " || request === "GET /user"
      ? Promise.resolve(
          Response.json(
            { message: "You have exceeded a secondary rate limit." },
            { status: 403 },
          ),
        )
      : undefined,
  );
  expect(await attempt()).toContain("answered with 403");
  expect([client.token(), unsaved.size]).toEqual([token, 0]);
});

test("a token without its rights is replaced through the new one", async () => {
  const { attempt, client, unsaved } = start();
  github.allow(token, "read");
  expect(await attempt()).toBeUndefined();
  expect(client.token()).toBe(next);
  expect([...unsaved]).toEqual([["GITHUB_TOKEN", next]]);
});

test("the page doesn't wait for the account, and has it later", async () => {
  const { details } = start();
  const wait = Promise.withResolvers<Response>();
  github.intercept((request) =>
    request === "GET /user" ? wait.promise : undefined,
  );
  const startedAt = performance.now();
  const names = async () =>
    (await details.read()).facts.map(({ name }) => name);
  expect(await names()).toEqual(["Repository"]);
  expect(performance.now() - startedAt).toBeLessThan(3000);
  wait.resolve(Response.json({ login: "sam" }));
  await Bun.sleep(20);
  expect(await names()).toEqual(["Repository", "Account"]);
});
