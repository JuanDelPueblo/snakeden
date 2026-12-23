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
): Promise<string | undefined> {
  const target = await answers.need("SNAKEDEN_RESTORE", {
    suggestion: targets[0],
    before: `This machine has no data for ${apps.join(", ")}. Setup can restore it from its newest backup. Places that may have one: ${targets.join(", ")}.`,
    check: (target) =>
      target === "no" || targets.includes(target)
        ? undefined
        : `No place is called ${target}. Type one of these: ${targets.join(", ")}.`,
  });
  return target === "no" ? undefined : target;
}

/** Restores apps with their data, and starts them. What has no backup is left as it is. */
export function restoreStep(
  client: Client,
  target: string,
  apps: string[],
  /** Apps whose data is here, but which don't start. A restore would replace that data with older one. */
  broken: () => string[],
): Step {
  let isTried = false;
  return {
    title: `Restore from ${target}`,
    async needed() {
      if (isTried) return [];
      const reports = await Promise.all(
        apps.map((one) => readApp(client, one)),
      );
      const missing = apps.filter((_, i) => !reports[i]?.deployed);
      return missing.length === 0
        ? []
        : [`Restore ${missing.join(", ")} from ${target}`];
    },
    async apply(say) {
      isTried = true;
      if (broken().length > 0) {
        say(
          `Nothing is restored, because that would also replace the data of ${broken().join(", ")}. Look at that first, and then run: snakeden restore --all "${target}"`,
        );
        return;
      }
      await waitForTarget(client, target);
      let last: string | undefined;
      const { status, problem } = await client.request(
        { kind: "restore-machine", target },
        ({ step }) => {
          if (!step || step === last) return;
          last = step;
          say(step);
        },
      );
      if (status !== "succeeded" && problem) say(problem);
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
