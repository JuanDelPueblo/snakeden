import type { Automation, Operation } from "@/core/types.ts";

/**
 * How the last run of an automation ended. A run that was started here can fail without the other
 * system ever hearing of it, so the newer of the two results counts.
 */
export function lastResult(
  { id, lastRun, since = "" }: Automation,
  operations: Operation[],
): NonNullable<Automation["lastRun"]> | undefined {
  const here = operations.find(
    ({ status, target }) =>
      status !== "running" && target.kind === "automation" && target.id === id,
  );
  // Without an end it was interrupted, and only the other system knows how it went on.
  if (
    !here?.finishedAt ||
    here.finishedAt < since ||
    (lastRun && lastRun.at > here.finishedAt)
  ) {
    return lastRun;
  }
  return {
    ...{ at: here.finishedAt, startedAt: here.startedAt },
    succeeded: here.status === "succeeded",
    ...(here.status === "stopped" && { stopped: true }),
    problem: here.problem,
  };
}
