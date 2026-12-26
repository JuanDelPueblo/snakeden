import type { FoundProblem } from "@/web/problems.ts";

/** Power can run out in minutes. Otherwise use the severity order shared with Activity. */
export function mostUrgent(problems: FoundProblem[]): FoundProblem | undefined {
  return problems.find(({ onBattery }) => onBattery) ?? problems[0];
}
