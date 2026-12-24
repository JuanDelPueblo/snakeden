import { afterEach, beforeEach, expect, test as anyTest } from "bun:test";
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
const first = "github_pat_only_for_tests";
const firstReader = "github_pat_for_the_machines_first";
const next = "github_pat_the_next_one_for_tests";
const nextReader = "github_pat_for_the_machines_second";
const writer = "GITHUB_TOKEN";
const reader = "GITHUB_MACHINES_TOKEN";
const id = `${machineId}/snakeden`;

let system: WholeSystem;
/** A den whose own secrets have its tokens, on a machine that has to sign in to read Git. */
beforeEach(async () => {
  if (!Bun.which("sops")) return;
  system = await wholeSystem(
    {
      [`${machineId}/machine.toml`]: "",
      [`${machineId}/snakeden/compose.yaml`]: plain,
    },
    { machinesToken: firstReader, pace: { graceMs: 1000, awayMs: 1000 } },
  );
  system.github.allow(firstReader, "read");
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
  await system.change("/api/config/apply", await system.applyAll());
  const { files } = await system.get<AppSettings>(
    `/api/apps/settings?id=${id}`,
  );
  const { file, version: seen } = files[0]!;
  const done = await system.change("/api/apps/settings", {
    ...{ id, files: [{ file, seen, text: compose }] },
    secrets: [
      { name: writer, value: first },
      { name: reader, value: firstReader },
    ],
  });
  expect(done.status).toBe("succeeded");
}, 60_000);
afterEach(async () => {
  if (Bun.which("sops")) await system.stop();
});

type Tokens = Partial<Record<typeof writer | typeof reader | "OTHER", string>>;
const replace = (tokens: Tokens, more = {}) =>
  system.post("/api/connections/replace-token", {
    id: "github",
    tokens: Object.entries(tokens).map(([name, value]) => ({ name, value })),
    ...more,
  });
const problemOf = async (response: Response) =>
  ((await response.json()) as { problem?: string }).problem;
/** How the operation ends, or why there is none. */
async function endOf(response: Response) {
  const answer = (await response.json()) as { id: string; problem?: string };
  if (answer.problem) return answer.problem;
  const { status, problem } = await system.endOf(answer.id);
  return problem ?? status;
}
const page = () => system.get<ConnectionPage>("/api/connections/one?id=github");
const secrets = () => system.github.file(`${id}/secrets.env`);
const unsavedOnPage = async () =>
  (await page()).tokens
    .filter(({ isUnsaved }) => isUnsaved)
    .map(({ name }) => name);
const findGithub = ({ connections }: DenState) =>
  connections.find((one) => one.id === "github");
const until = (state: "connected" | "failed") =>
  system.until((all) => findGithub(all)?.state === state, `GitHub ${state}`);
/** Lets the new ones in, and both old ones out. */
async function endBoth() {
  system.github.allow(first, undefined);
  system.github.allow(firstReader, undefined);
  allowNext();
  await until("failed");
}
function allowNext() {
  system.github.allow(next, "write");
  system.github.allow(nextReader, "read");
}
const tokenOnMachine = () =>
  readFileSync(join(system.agentFolder, "repo-token"), "utf8");

test("a token that can't do everything never takes the place of a good one", async () => {
  const before = await secrets();
  system.github.allow(next, "read");
  system.github.allow("github_pat_that_can_also_write", "write");
  for (const [tokens, words] of [
    [{ [writer]: "too short" }, "token isn't complete"],
    [{ [writer]: `${next}\nOTHER=1` }, "token isn't complete"],
    [{ [writer]: "github_pat_that_nobody_knows" }, "doesn't accept this"],
    [{ [writer]: next }, "lacks a permission"],
    [{ [writer]: first }, "uses this GITHUB_TOKEN already"],
    // The den wouldn't start with it.
    [{ [writer]: firstReader }, "can't be the same token"],
    [{ [writer]: next, [reader]: next }, "can't be the same token"],
    [{ [reader]: "github_pat_that_can_also_write" }, "Every machine gets it"],
    [{ OTHER: next }, "doesn't use OTHER"],
    [{}, "saved already"],
  ] as [Tokens, string][]) {
    const answer = await replace(tokens);
    expect(answer.status).toBeGreaterThanOrEqual(400);
    const problem = await problemOf(answer);
    expect(problem).toContain(words);
    for (const value of Object.values(tokens)) {
      expect(problem).not.toContain(value);
    }
  }
  expect(await secrets()).toBe(before);
  expect(await unsavedOnPage()).toEqual([]);
}, 60_000);

test("a good token is saved through the old one, encrypted, and shows up nowhere", async () => {
  const before = await secrets();
  allowNext();
  expect(await endOf(await replace({ [writer]: next }))).toBe("succeeded");
  const after = await secrets();
  expect(after).not.toBe(before);
  for (const text of [
    ...[after, system.agentLog()],
    JSON.stringify([await system.read(), await page()]),
    (await system.github.log()).join("\n"),
  ]) {
    expect(text).not.toContain(next);
  }
  // Git has it now, and this den still runs with the one before.
  expect(await problemOf(await replace({ [reader]: next }))) //
    .toContain("can't be the same token");
}, 60_000);

test("when only one has ended, a new one for it is enough", async () => {
  allowNext();
  system.github.allow(first, undefined);
  await until("failed");
  expect(await endOf(await replace({ [writer]: next }))).toBe("succeeded");
  // The den goes on with it, although nothing has restarted here.
  await until("connected");

  system.github.allow(firstReader, undefined);
  await system.post("/api/connections/test", { id: "github" });
  const problem = "GitHub refuses GITHUB_MACHINES_TOKEN";
  await system.until(
    (all) => findGithub(all)?.problem?.includes(problem),
    "the end of the other token in the list",
  );
  const { alerts } = await system.read();
  expect(alerts.find((one) => one.id === "github/machines")).toMatchObject({
    text: expect.stringContaining(problem),
  });
  expect(await endOf(await replace({ [reader]: nextReader }))).toBe(
    "succeeded",
  );
  // The machine keeps it for its next start.
  expect(tokenOnMachine()).toBe(nextReader);
  await system.until((all) => !findGithub(all)?.problem, "the end of it");
}, 60_000);

test("when both have ended, one alone asks for the other, and both are one commit", async () => {
  await endBoth();
  const refused = (await page()).tokens.map(({ isRefused }) => isRefused);
  expect(refused).toEqual([true, true]);
  const before = await secrets();
  for (const [alone, other] of [
    [{ [writer]: next }, reader],
    [{ [reader]: nextReader }, writer],
  ] as const) {
    expect(await problemOf(await replace(alone))).toBe(
      `${other} doesn't work anymore. Enter a new one for it as well.`,
    );
  }
  expect(await secrets()).toBe(before);
  expect(await unsavedOnPage()).toEqual([]);
  // A mistake in one of them doesn't use the other either.
  const mistyped = { [writer]: next, [reader]: "github_pat_with_a_mistake" };
  expect(await problemOf(await replace(mistyped))).toContain(
    "doesn't accept this GITHUB_MACHINES_TOKEN",
  );
  expect(findGithub(await system.read())?.state).toBe("failed");

  const commits = (await system.github.log()).length;
  // The order of the two doesn't matter.
  const both = { [reader]: nextReader, [writer]: next };
  expect(await endOf(await replace(both))).toBe("succeeded");
  expect((await system.github.log()).length).toBe(commits + 1);
  expect(await secrets()).not.toBe(before);
  expect(tokenOnMachine()).toBe(nextReader);
  await until("connected");
  expect(await unsavedOnPage()).toEqual([]);
}, 60_000);

test("a save that fails says so, and works later with nothing new or the same again", async () => {
  await endBoth();
  await system.killAgent();
  await system.until(({ machines }) => !machines[0]!.online, "the machine off");
  const before = await secrets();
  expect(await problemOf(await replace(both))).toContain("doesn't answer");
  expect(await secrets()).toBe(before);
  expect(await unsavedOnPage()).toEqual([writer, reader]);
  await system.until(
    (all) => findGithub(all)?.problem?.includes("aren't saved yet"),
    "the tokens that aren't saved in the list",
  );
  // The same again ends in the same way, and not with "uses this token already".
  expect(await problemOf(await replace(both))).toContain("doesn't answer");

  system.startAgent();
  await system.until(({ machines }) => machines[0]!.online, "the machine");
  // GitHub itself can refuse it too.
  system.github.protect("Changes must be made through a pull request.");
  expect(await endOf(await replace({}))).toContain("rules of the repository");
  expect(await unsavedOnPage()).toEqual([writer, reader]);
  // That isn't a fault of the token.
  expect((await page()).refusedAt).toBeUndefined();
  system.github.protect(undefined);
  expect(await endOf(await replace({}))).toBe("succeeded");
  expect(await secrets()).not.toBe(before);
  expect(await unsavedOnPage()).toEqual([]);
  expect(await problemOf(await replace(both))).toContain("already");
}, 90_000);

test("after a restart in the middle, the same tokens work again", async () => {
  await endBoth();
  await system.killAgent();
  await system.until(({ machines }) => !machines[0]!.online, "the machine off");
  expect(await problemOf(await replace(both))).toContain("doesn't answer");
  await system.stopDen();
  await system.startDen();
  // The old ones are back.
  await until("failed");
  expect(await unsavedOnPage()).toEqual([]);
  system.startAgent();
  await system.until(system.app("snakeden"), "the den as an app");
  expect(await endOf(await replace(both))).toBe("succeeded");
  await until("connected");
}, 90_000);

/** Waits until nothing goes on anymore and the den knows its own app again. */
async function settle(): Promise<void> {
  await system.until(
    (all) =>
      all.machines[0]?.online &&
      system.app("snakeden")(all) &&
      !all.operations.some(({ status }) => status === "running") &&
      findGithub(all)?.state !== "connecting",
    "the end of what was going on",
    40_000,
  );
}
/** What "Try again" does, with the changes that the dialog shows. */
async function tryAgain(tokens: Tokens = {}): Promise<string> {
  const all = await system.read();
  const { otherChanges } = system.app("snakeden")(all)?.settingsInGit ?? {};
  return await endOf(await replace(tokens, { otherChanges: otherChanges?.id }));
}
/** A den that starts now has the new tokens and gets through with them. */
async function expectNewAfterRestart(): Promise<void> {
  await system.stopDen();
  await system.startDen();
  await until("connected");
  await settle();
  expect(findGithub(await system.read())?.problem).toBeUndefined();
  expect(await unsavedOnPage()).toEqual([]);
  const file = join(system.agentFolder, "secrets/snakeden/.env");
  expect(readFileSync(file, "utf8")).toContain(next);
  expect(readFileSync(file, "utf8")).toContain(nextReader);
}
const both = { [writer]: next, [reader]: nextReader };

test("a restart of the den right after saving loses nothing", async () => {
  await endBoth();
  const release = system.holdDocker();
  const before = await secrets();
  expect((await replace(both)).status).toBe(200);
  const end = Date.now() + 15_000;
  while ((await secrets()) === before && Date.now() < end) await Bun.sleep(25);
  await system.stopDen();
  release();
  await system.startDen();
  await settle();
  // It started before the machine had installed them, or after that.
  if (findGithub(await system.read())?.state === "failed") {
    let result = await tryAgain(both);
    // The den hears of its own change only now, because the machine can read Git again.
    while (result.includes("has other changes") && Date.now() < end + 15_000) {
      result = await tryAgain();
    }
    expect(result).toBe("succeeded");
  }
  await expectNewAfterRestart();
}, 90_000);

/** From before the first step to after the last one. */
for (const ms of [0, 60, 150, 300, 450, 600, 800, 1000, 1300, 1700]) {
  test(`the machine goes away ${ms} ms after the start, and trying again is enough`, async () => {
    await endBoth();
    const answer = replace(both).then(
      async (response) => (await response.json()) as { id?: string },
    );
    await Bun.sleep(ms);
    await system.killAgent();
    const { id: started } = await answer;
    await system.until(
      ({ machines }) => !machines[0]!.online,
      "the machine off",
    );
    system.startAgent();
    await settle();
    const { operations } = await system.read();
    // The page never says that all is well before it is.
    const isDone = operations.some(
      ({ id, status }) => id === started && status === "succeeded",
    );
    expect(await unsavedOnPage()).toEqual(isDone ? [] : [writer, reader]);
    if (!isDone) expect(await tryAgain()).toBe("succeeded");
    await expectNewAfterRestart();
  }, 120_000);
}

test("other changes in Git go along only after somebody has seen them", async () => {
  const more = { [`${id}/compose.yaml`]: `${compose}      TZ: UTC\n` };
  await system.github.push("main", more);
  await system.post("/api/config/check", { id: `agent:${machineId}` });
  const changes = await system.until(
    (all) => system.app("snakeden")(all)?.settingsInGit?.otherChanges,
    "the other changes",
  );
  await endBoth();
  expect(await problemOf(await replace(both))).toContain("has other changes");
  // Nothing is in use, because it was asked first.
  expect(findGithub(await system.read())?.state).toBe("failed");
  expect(await unsavedOnPage()).toEqual([]);
  const seen = { otherChanges: changes.id };
  expect(await endOf(await replace(both, seen))).toBe("succeeded");
}, 60_000);

test("an account that GitHub shuts out doesn't keep the old token in use", async () => {
  system.github.allow(first, "none");
  allowNext();
  await until("failed");
  expect(await endOf(await replace({ [writer]: next }))).toBe("succeeded");
  await until("connected");
}, 60_000);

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
}, 60_000);
