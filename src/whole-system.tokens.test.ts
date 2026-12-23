import { afterAll, beforeAll, expect, test as anyTest } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DenState } from "./core/types.ts";
import type { AppSettings } from "./features/apps/settings-api.ts";
import type { ConnectionPage } from "./features/connections/shared.ts";
import { machineId, wholeSystem, type WholeSystem } from "./whole-system.ts";

/** The machine encrypts the tokens with it. */
const test = anyTest.skipIf(!Bun.which("sops"));

const plain = `services:
  snakeden:
    image: example/snakeden:1.0.0
`;
const compose = `${plain}    environment:
      GITHUB_TOKEN: \${GITHUB_TOKEN}
      GITHUB_MACHINES_TOKEN: \${GITHUB_MACHINES_TOKEN}
`;
const next = "github_pat_the_next_one_for_tests";
const last = "github_pat_the_last_one_for_tests";
const reader = "github_pat_for_the_machines_first";
const nextReader = "github_pat_for_the_machines_second";

let system: WholeSystem;
beforeAll(async () => {
  system = await wholeSystem(
    {
      [`${machineId}/machine.toml`]: "",
      [`${machineId}/snakeden/compose.yaml`]: plain,
    },
    { machinesToken: reader },
  );
  system.github.allow(reader, "read");
  await system.join();
  system.startAgent();
  const { publicKey } = await system.until(
    ({ machines }) => machines[0]?.missingKey,
    "the key that Git doesn't have",
  );
  await system.post("/api/machines/save-key", { id: machineId, publicKey });
  await system.until(
    ({ machines }) => !machines[0]!.missingKey,
    "the key in Git",
  );
}, 30_000);
afterAll(() => system.stop());

const replace = (value: string, name = "GITHUB_TOKEN") =>
  system.post("/api/connections/replace-token", {
    ...{ id: "github", name, value },
  });
const problemOf = async (response: Response) =>
  ((await response.json()) as { problem?: string }).problem;
const page = () => system.get<ConnectionPage>("/api/connections/one?id=github");
const secrets = () => system.github.file(`${machineId}/snakeden/secrets.env`);
const endOf = async (response: Response) => {
  const answer = (await response.json()) as { id: string; problem?: string };
  expect(answer.problem).toBeUndefined();
  return await system.endOf(answer.id);
};

test("the tokens of the den are in its own secrets first", async () => {
  const id = `${machineId}/snakeden`;
  await system.change("/api/config/apply", await system.applyAll());
  const { files } = await system.get<AppSettings>(
    `/api/apps/settings?id=${id}`,
  );
  const { file, version: seen } = files[0]!;
  const done = await system.change("/api/apps/settings", {
    ...{ id, files: [{ file, seen, text: compose }] },
    secrets: [
      { name: "GITHUB_TOKEN", value: "github_pat_only_for_tests" },
      { name: "GITHUB_MACHINES_TOKEN", value: reader },
    ],
  });
  expect(done.status).toBe("succeeded");
  expect((await page()).tokenApp).toBe(id);
}, 30_000);

test("a token that can't do everything never takes the place of a good one", async () => {
  const before = await secrets();
  system.github.allow(next, "read");
  for (const [value, words] of [
    ["too short", "isn't a whole token"],
    [`${next}\nOTHER=1`, "isn't a whole token"],
    ["github_pat_that_nobody_knows", "doesn't accept this token"],
    [next, "lacks a permission"],
    ["github_pat_only_for_tests", "uses this token already"],
    // The den wouldn't start with it.
    [reader, "GITHUB_MACHINES_TOKEN is the same token"],
  ] as const) {
    const answer = await replace(value);
    expect(answer.status).toBeGreaterThanOrEqual(400);
    const problem = await problemOf(answer);
    expect(problem).toContain(words);
    expect(problem).not.toContain(value);
  }
  expect(await problemOf(await replace(next, "DEN_PASSWORD"))).toContain(
    "doesn't use DEN_PASSWORD",
  );
  expect(await secrets()).toBe(before);
}, 30_000);

test("a good token is saved through the old one, encrypted, and shows up nowhere", async () => {
  const before = await secrets();
  system.github.allow(next, "write");
  const done = await endOf(await replace(next));
  expect(done).toMatchObject({
    ...{ status: "succeeded", action: "settings" },
  });
  const after = await secrets();
  expect(after).not.toBe(before);
  for (const text of [
    ...[after, JSON.stringify(done), system.agentLog()],
    JSON.stringify([await system.read(), await page()]),
    (await system.github.log()).join("\n"),
  ]) {
    expect(text).not.toContain(next);
  }
}, 30_000);

test("the two tokens can't become the same one, also before the den has restarted", async () => {
  // Git has it since the last test, and this den still runs with the one before.
  expect(await problemOf(await replace(next, "GITHUB_MACHINES_TOKEN"))) //
    .toContain("GITHUB_TOKEN is the same token");
}, 30_000);

test("when GitHub refuses the old token, the new one saves itself", async () => {
  system.github.allow("github_pat_only_for_tests", undefined);
  system.github.allow(last, "write");
  await system.until(
    ({ connections }: DenState) =>
      connections.find(({ id }) => id === "github")?.state === "failed",
    "the end of the old token",
  );
  const before = await secrets();
  const done = await endOf(await replace(last));
  expect(done.status).toBe("succeeded");
  expect(await secrets()).not.toBe(before);
  // The den goes on with it, although nothing has restarted here.
  await system.until(
    ({ connections }: DenState) =>
      connections.find(({ id }) => id === "github")?.state === "connected",
    "GitHub",
  );
}, 30_000);

test("a token that lost its rights doesn't stand in the way of a new one", async () => {
  system.github.allow(last, "read");
  const again = "github_pat_after_the_last_one";
  system.github.allow(again, "write");
  const done = await endOf(await replace(again));
  expect(done.status).toBe("succeeded");
}, 30_000);

test("the machines may only read, and get another token when the old one has ended", async () => {
  const name = "GITHUB_MACHINES_TOKEN";
  system.github.allow("github_pat_that_can_also_write", "write");
  expect(
    await problemOf(await replace("github_pat_that_can_also_write", name)),
  ).toContain("Every machine gets it");
  system.github.allow(reader, undefined);
  system.github.allow(nextReader, "read");
  const done = await endOf(await replace(nextReader, name));
  expect(done.status).toBe("succeeded");
  // The machine couldn't ask Git with the old one, and keeps the new one for its next start.
  const file = join(system.agentFolder, "repo-token");
  await system.until(
    () => readFileSync(file, "utf8") === nextReader,
    "the new token on the machine",
  );
}, 30_000);

test("a test asks only what the settings name", async () => {
  const asked = system.github.requests.length;
  const answer = await system.post("/api/connections/test", {
    ...{ id: "github", url: "http://127.0.0.1:1", address: "elsewhere" },
  });
  expect(await answer.json()).toEqual({ tookMs: expect.any(Number) });
  expect(system.github.requests.length).toBeGreaterThan(asked);
  const unknown = await system.post("/api/connections/test", {
    id: "https://example.com",
  });
  expect(unknown.status).toBe(404);
  const machine = await system.post("/api/connections/test", {
    id: `machine/${machineId}`,
  });
  expect(machine.status).toBe(200);
}, 30_000);
