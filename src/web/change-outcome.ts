import { describeChange } from "@/core/change-words.ts";
import type { Operation } from "@/core/types.ts";

/**
 * Actions that put a different version or settings in place, and can go back to the earlier state
 * when the change fails.
 */
const recoverable = new Set([
  "deploy",
  "install",
  "restore",
  "settings",
  "undo",
  "update",
]);

export type RecoveryState = "restored" | "unconfirmed";

export type ChangeOutcome = {
  /** What happened, without the recovery note that `describeChange` adds. */
  headline: string;
  /** Only when recovery applies: confirmed, or not confirmed. */
  recovery?: RecoveryState;
};

/** Only the agent can confirm that the previous version and data came back. */
export function appRecovery({
  action,
  status,
  target,
  steps,
  appRecovered,
  asks,
}: Operation): RecoveryState | undefined {
  if (target.kind !== "app" || !recoverable.has(action)) return undefined;
  if (appRecovered) return "restored";
  if (status === "interrupted") return "unconfirmed";
  if (status !== "failed" || asks) return undefined;
  // A failed download never reached the point where it could change the app.
  if (
    steps.length === 1 &&
    steps[0]?.status === "failed" &&
    [
      "Downloading the new version",
      "Downloading images",
      "Checking the new version",
    ].includes(steps[0].title)
  )
    return undefined;
  return "unconfirmed";
}

/**
 * The result of one change, with the update and its recovery told apart. The update's own result
 * keeps the same words as everywhere else, while the recovery has an exact state of its own.
 */
export function describeChangeOutcome(operation: Operation): ChangeOutcome {
  const headline = describeChange(
    operation.appRecovered
      ? { ...operation, appRecovered: undefined }
      : operation,
  );
  const recovery = appRecovery(operation);
  return recovery ? { headline, recovery } : { headline };
}
