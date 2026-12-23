import { AgentProblem } from "../system.ts";

export type Say = (line: string) => void;

/** One thing that setup takes care of. It has no memory: `needed` looks at what is there. */
export type Step = {
  /** What the person sees while it runs, for example "Write the config repo". */
  title: string;
  /**
   * What it would change, a sentence for each thing, or nothing when it is done. While an earlier
   * step isn't done, it says what it will do after that. It never changes anything.
   */
  needed: () => Promise<string[]>;
  /** Does it. Can start from any state that an interrupted run leaves behind. */
  apply: (say: Say) => Promise<void>;
};

/** What all steps together would change. */
export async function plan(steps: Step[]): Promise<string[]> {
  const sentences: string[] = [];
  for (const step of steps) sentences.push(...(await step.needed()));
  return sentences;
}

/** Resolves to whether anything changed. */
export async function apply(steps: Step[], say: Say): Promise<boolean> {
  let changed = false;
  for (const step of steps) {
    // Asked now and not taken from the plan, because an earlier step may have done it.
    if ((await step.needed()).length === 0) continue;
    say(step.title);
    await step.apply((line) => say(`  ${line}`));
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
