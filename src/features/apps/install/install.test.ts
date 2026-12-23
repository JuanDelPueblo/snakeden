import { expect, test } from "bun:test";
import type { Den } from "../../../core/den.ts";
import {
  type AppsDriver,
  Problem,
  type Progress,
  type UpdatesDriver,
} from "../../../core/drivers.ts";
import type { NewOperation } from "../../../core/operations.ts";
import { catalog } from "./catalog.ts";
import {
  finalValue,
  makePassword,
  type PlanAgain,
  resumeInstall,
  startInstall,
  Turns,
} from "./install.ts";
import { planInstall, type Surroundings } from "./plan.ts";

const key = `age1${"q".repeat(58)}`;
const surroundings: Surroundings = {
  machine: { id: "home", name: "Home server" },
  repo: new Map([
    [
      ".sops.yaml",
      `creation_rules:\n  - path_regex: ^home/\n    age: ${key}\n`,
    ],
    ["home/machine.toml", ""],
  ]),
  ...{ pools: [], others: [], isKeyMissing: false },
  dens: { role: "main" },
};
const template = catalog.find(({ id }) => id === "miniflux")!;
const planned = planInstall(
  template,
  {
    ...{ machine: "home", template: "miniflux", name: "News" },
    ...{ address: "news.example.com", updatesItself: false },
    access: "everyone",
    answers: { admin_user: "sam", admin_password: "correct horse" },
  },
  surroundings,
);
if ("mistakes" in planned) throw new Error(JSON.stringify(planned.mistakes));

type Fakes = {
  /** Why the machine doesn't get the app to work. */
  problem?: string;
  /** Whether it's on the machine after that. Undefined when the machine is silent. */
  isThere?: boolean;
  gitProblem?: Problem;
  removeProblem?: Problem;
  planAgain?: PlanAgain;
};

/** Installs with a machine and a Git that only exist here. */
async function install({
  problem,
  isThere,
  gitProblem,
  removeProblem,
  planAgain,
}: Fakes) {
  const calls: string[] = [];
  const stages: string[] = [];
  let git: Record<string, string> = {};
  let sealed: { name: string; value: string }[] = [];
  const driver = {
    async sealSecrets(_: string, values: typeof sealed) {
      sealed = values;
      const lines = values.map(({ name }) => `${name}=ENC[x]\n`);
      const rest = `sops_age__list_0__map_recipient=${key}\nsops_mac=ENC[x]\n`;
      return { file: "", seen: "", text: lines.join("") + rest };
    },
    async installApp(_: string, __: unknown, progress: Progress) {
      progress.continues?.("job-1");
      if (problem) throw new Problem(problem);
    },
    async hasApp() {
      if (isThere === undefined) throw new Problem("It's silent.", 503);
      return isThere;
    },
    async checkFiles() {},
  } as unknown as AppsDriver;
  const updates = {
    async addFolder({ files }: { files: Record<string, string> }) {
      calls.push("add");
      if (gitProblem) throw gitProblem;
      git = files;
    },
    async removeFolder() {
      calls.push("remove");
      if (removeProblem) throw removeProblem;
      git = {};
    },
  } as unknown as UpdatesDriver;
  let started: NewOperation | undefined;
  let done: Promise<void> = Promise.resolve();
  const den = {
    operations: {
      start(
        operation: NewOperation,
        run: (progress: Progress) => Promise<void>,
      ) {
        started = operation;
        done = run({
          step() {},
          continues: (job) => stages.push(job),
        });
      },
    },
  } as unknown as Den;
  if ("mistakes" in planned) throw new Error("There is no plan.");
  const now = { planned, surroundings };
  const connected = { driver, git: updates };
  startInstall(
    ...([den, planned, template, connected, new Turns()] as const),
    planAgain ?? (async () => now),
  );
  const error = await done.then(
    () => undefined,
    (reason: unknown) => String(reason),
  );
  return { error, calls, stages, git, sealed, started: started! };
}

test("an install keeps every value away from Git and from the history", async () => {
  const { error, git, sealed, started, stages } = await install({});
  expect(error).toBeUndefined();
  expect(sealed.map(({ name }) => name)).toEqual([
    "DB_PASSWORD",
    "ADMIN_PASSWORD",
  ]);
  expect(sealed[1]!.value).toBe("correct horse");
  expect(sealed[0]!.value).toMatch(/^[A-Za-z0-9]{32}$/);
  for (const text of [
    JSON.stringify(git),
    JSON.stringify(started),
    ...stages,
  ]) {
    for (const { value } of sealed) expect(text).not.toContain(value);
  }
  expect(stages.map((one) => JSON.parse(one))).toEqual([
    { at: "git" },
    { at: "machine", job: "job-1" },
  ]);
});

test("after a failure, nothing is left, or the message says what is", async () => {
  const problem = "It crashes.";
  const gone = await install({ problem, isThere: false });
  expect(gone.calls).toEqual(["add", "remove"]);
  expect(gone.git).toEqual({});
  expect(gone.error).toEndWith(
    "It crashes. Nothing of News is left on the machine or in Git.",
  );

  // It may run there, and without its files in Git nobody would know it.
  const silent = await install({ problem });
  expect(silent.calls).toEqual(["add"]);
  expect(silent.error).toContain("nobody can tell now if it's on the machine");
  const there = await install({ problem, isThere: true });
  expect(there.calls).toEqual(["add"]);
  expect(there.error).toContain("still on the machine and in Git");

  const stuck = await install({
    ...{ problem, isThere: false },
    removeProblem: new Problem("GitHub doesn't answer."),
  });
  expect(stuck.error).toContain("Git may still have the folder home/news");
});

test("a refused commit is only an answer, and a lost one is taken back", async () => {
  const refused = await install({
    gitProblem: new Problem("Git has a folder home/news already.", 409),
  });
  expect(refused.calls).toEqual(["add"]);
  const lost = await install({ gitProblem: new Problem("No answer.", 502) });
  expect(lost.calls).toEqual(["add", "remove"]);
});

test("an install that never reached Git ends with the next den", async () => {
  const git = {
    readConfig: async () => ({ commit: "x", files: new Map() }),
  } as unknown as UpdatesDriver;
  const unfinished = {
    ...{ id: "1", action: "install", job: '{"at":"git"}' },
    target: { kind: "app" as const, id: "home/news", name: "News" },
    context: { contents: '{"compose.yaml":"abc"}' },
  };
  await expect(
    resumeInstall(unfinished, {} as AppsDriver, git, { step() {} }),
  ).rejects.toThrow("so nothing was installed");
});

test("only a hash of some passwords is kept", async () => {
  const about = { name: "PASSWORD", length: 0, value: "correct horse" };
  expect(await finalValue(about)).toBe("correct horse");
  const hashed = await finalValue({ ...about, hash: "argon2id" });
  expect(hashed).toStartWith("$argon2id$");
  expect(await Bun.password.verify("correct horse", hashed)).toBe(true);
});

test("made up passwords have the wanted length and are never the same", () => {
  const all = Array.from({ length: 50 }, () => makePassword(40));
  expect(all.every((one) => /^[A-Za-z0-9]{40}$/.test(one))).toBeTrue();
  expect(new Set(all).size).toBe(50);
});

test("what has changed since the person looked stops an install", async () => {
  const mistakes = [{ field: "address", text: "Another app has it." }];
  const taken = await install({ planAgain: async () => ({ mistakes }) });
  expect(taken.calls).toEqual([]);
  expect(taken.error).toEndWith("Another app has it. Nothing was installed.");

  if ("mistakes" in planned) throw new Error("There is no plan.");
  const other = { ...planned, plan: { ...planned.plan, id: "other" } };
  const changed = await install({
    planAgain: async () => ({ planned: other, surroundings }),
  });
  expect(changed.calls).toEqual([]);
  expect(changed.error).toContain("Something has changed");
});

test("installs take turns, also after one that fails", async () => {
  const turns = new Turns();
  const seen: string[] = [];
  const work = (name: string, fails = false) =>
    turns.take(
      async () => {
        seen.push(`${name} begins`);
        await Bun.sleep(1);
        seen.push(`${name} ends`);
        if (fails) throw new Error(name);
      },
      () => seen.push(`${name} waits`),
    );
  await Promise.allSettled([work("a", true), work("b")]);
  await work("c");
  expect(seen).toEqual([
    ...["b waits", "a begins", "a ends"],
    ...["b begins", "b ends", "c begins", "c ends"],
  ]);
});
