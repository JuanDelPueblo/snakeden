import { AgentProblem } from "../system.ts";

/** One thing that setup takes care of. It has no memory: `needed` looks at what is there. */
export type Step = {
  /** What the person sees while it runs, for example "Get the config repo". */
  title: string;
  /**
   * What it would change, a sentence for each thing, or nothing when it is done. While an earlier
   * step isn't done, it says what it will do after that. It never changes anything.
   */
  needed: () => Promise<string[]>;
  /** Does it. Can start from any state that an interrupted run leaves behind. */
  apply: () => Promise<void>;
};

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
      throw new AgentProblem(
        `"${step.title}" didn't work. This is still to do:\n${left.map((sentence) => `- ${sentence}`).join("\n")}`,
      );
    }
  }
  return changed;
}
