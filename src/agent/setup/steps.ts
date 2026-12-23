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
  /** How long it can take after `apply` until `needed` sees it. */
  settlesWithinMs?: number;
};

/** Enough for the agent, whose report is a moment behind, and for an API that answers with what it knew. */
const usualSettlingMs = 20_000;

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
    const left = await leftAfter(step);
    if (left.length > 0) {
      throw new AgentProblem(
        `"${step.title}" didn't work. This is still to do:\n${left.map((sentence) => `- ${sentence}`).join("\n")}`,
      );
    }
  }
  return changed;
}

/** What is still to do. What was started may need a moment until it shows, so one look isn't enough. */
async function leftAfter(step: Step): Promise<string[]> {
  const { settlesWithinMs = usualSettlingMs } = step;
  const end = performance.now() + settlesWithinMs;
  for (let waitMs = 100; ; waitMs = Math.min(waitMs * 2, 2000)) {
    const left = await step.needed();
    const restMs = end - performance.now();
    if (left.length === 0 || restMs <= 0) return left;
    await Bun.sleep(Math.min(waitMs, restMs));
  }
}
