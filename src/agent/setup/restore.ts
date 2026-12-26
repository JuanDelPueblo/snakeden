import { type Files } from "../../config/files.ts";
import { readMachine } from "../../config/machine.ts";
import type { Client } from "../command/client.ts";
import { AgentProblem } from "../system.ts";
import type { Answers } from "./answers.ts";
import { readApp } from "./apps.ts";
import type { Step } from "./steps.ts";

/** The names of the places with backups of this machine, those first that are always there. */
export function backupTargets(files: Files, machine: string): string[] {
  const text = files.get(`${machine}/machine.toml`) ?? "";
  const targets = readMachine(text, () => {}).backup?.targets ?? [];
  const isDisk = ({ kind }: (typeof targets)[number]) => kind === "disk";
  return [
    ...targets.filter((one) => !isDisk(one)),
    ...targets.filter(isDisk),
  ].map(({ name }) => name);
}

/** Asks where to restore the data of these apps from. Undefined for nowhere. */
export async function askTarget(
  answers: Answers,
  targets: string[],
  apps: string[],
  mainMissing: boolean,
): Promise<string | undefined> {
  if (apps.length === 0) return;
  if (targets.length === 0) {
    if (!mainMissing) return;
    // A prepared repo can describe either a first install or a lost den.
    if (answers.find("SNAKEDEN_RESTORE") !== "no") {
      throw recoveryProblem(
        "The main den has no local database or backup destination. Restore its data or add a backup destination to machine.toml.",
      );
    }
    answers.keep("SNAKEDEN_RESTORE", "no");
    return;
  }
  const target = await answers.need("SNAKEDEN_RESTORE", {
    suggestion: targets[0],
    before: `This machine has no data for ${apps.join(", ")}. Setup can restore it from its newest backup. Places that may have one: ${targets.join(", ")}.`,
    check: (target, isTyped) => {
      if (target === "no" && mainMissing && isTyped) {
        throw recoveryProblem(
          "The main den has no local database. Choose a backup to restore it.",
        );
      }
      return target === "no" || targets.includes(target)
        ? undefined
        : `No place is called ${target}. Type one of these: ${targets.join(", ")}.`;
    },
  });
  return target === "no" ? undefined : target;
}

export function recoveryProblem(why: string): AgentProblem {
  return new AgentProblem(
    `Setup stopped before starting a new den. ${why}

Fix the problem, then run "snakeden setup --again" to restore the den. A new den loses the old history and trust. You will need to add the other machines again and set up notifications on your devices.

To deliberately start a new den, run:

  SNAKEDEN_RESTORE=no snakeden setup --again`,
  );
}

type MainDenRestore = {
  /** The app that is the SnakeDen of this machine. */
  app: string;
  /** Whether its data is back on disk. */
  isBack: () => boolean;
  /** Called when its restore fails, before setup stops. */
  failed?: () => Promise<void> | void;
};

/** Restores apps with their data, and starts them. What has no backup is left as it is. */
export function restoreStep(
  client: Client,
  target: string,
  apps: string[],
  {
    broken,
    main,
  }: {
    /** Apps whose data is here, but which don't start. A restore would replace that data with older one. */
    broken: () => string[];
    /** The SnakeDen of this machine, when the restore has to bring it back. */
    main?: MainDenRestore;
  },
): Step {
  let isTried = false;
  const failMain = async (why: string): Promise<never> => {
    try {
      await main?.failed?.();
    } catch {
      why +=
        " Setup couldn't remove the temporary machine identity. Check the service and its data directory before retrying.";
    }
    throw recoveryProblem(
      `The main den couldn't be restored from "${target}". ${why}`,
    );
  };
  return {
    title: `Restore from ${target}`,
    async needed() {
      if (isTried) return [];
      const reports = await Promise.all(
        apps.map((one) => readApp(client, one)),
      );
      const missing = apps.filter((app, i) =>
        main?.app === app ? !main.isBack() : !reports[i]?.deployed,
      );
      return missing.length === 0
        ? []
        : [`Restore ${missing.join(", ")} from ${target}`];
    },
    async apply(say) {
      isTried = true;
      const brokenApps = broken();
      if (brokenApps.length > 0) {
        if (main && !main.isBack()) {
          return await failMain(
            `The restore was skipped, because it would also replace the data of ${brokenApps.join(", ")}. Those apps have data that doesn't start.`,
          );
        }
        say(
          `Nothing is restored, because that would also replace the data of ${brokenApps.join(", ")}. Look at that first, and then run: snakeden restore --all "${target}"`,
        );
        return;
      }
      let problem: string | undefined;
      try {
        await waitForTarget(client, target);
        let last: string | undefined;
        const result = await client.request(
          { kind: "restore-machine", target },
          ({ step }) => {
            if (!step || step === last) return;
            last = step;
            say(step);
          },
        );
        if (result.status !== "succeeded" && result.problem) {
          problem = result.problem;
        }
      } catch (error) {
        if (!main) throw error;
        const message = error instanceof Error ? error.message : String(error);
        if (!main.isBack()) return await failMain(message);
        // Restoring the full machine can fail after it has already restored the den.
        say(message);
        return;
      }
      if (main && !main.isBack()) {
        return await failMain(
          problem ??
            "The restore finished, but the data of SnakeDen on this machine is still missing.",
        );
      }
      if (problem) say(problem);
    },
  };
}

/** The service needs a moment until it has read the settings. */
async function waitForTarget(client: Client, target: string): Promise<void> {
  const end = performance.now() + 60_000;
  for (;;) {
    const { backups } = await client.requireState();
    if (backups?.targets.some(({ name }) => name === target)) return;
    if (performance.now() > end) {
      throw new AgentProblem(
        `The service doesn't know the backups in ${target} yet. "snakeden backups" shows why.`,
      );
    }
    await Bun.sleep(500);
  }
}
