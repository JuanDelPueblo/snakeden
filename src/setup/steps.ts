import { Problem } from "../core/drivers.ts";
import type { Step } from "./types.ts";

export type Planned = { step: Step; sentences: string[] };

/** The steps that have something to do. */
export async function plan(steps: Step[]): Promise<Planned[]> {
  const planned: Planned[] = [];
  for (const step of steps) {
    const sentences = await step.needed();
    if (sentences.length > 0) planned.push({ step, sentences });
  }
  return planned;
}

/** Resolves to whether anything changed. */
export async function apply(
  steps: Step[],
  say: (line: string) => void,
): Promise<boolean> {
  let changed = false;
  for (const step of steps) {
    // Asked now and not taken from the plan, because an earlier step may have done it.
    if ((await step.needed()).length === 0) continue;
    say(step.title);
    await step.apply();
    changed = true;
    const left = await step.needed();
    if (left.length > 0) {
      throw new Problem(
        `"${step.title}" didn't work. This is still to do:\n${left.map((sentence) => `- ${sentence}`).join("\n")}`,
      );
    }
  }
  return changed;
}
