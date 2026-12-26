import { describeChangeHere } from "@/core/change-words.ts";
import type { App, Operation, OperationStep } from "@/core/types.ts";
import { appRecovery } from "@/web/change-outcome.ts";
import { readImage } from "./describe.ts";

export type RecoveryState = "confirmed" | "not-confirmed" | "not-needed";

export type FailedUpdateOutcome = {
  kind: "failed-update";
  title: string;
  updateWord: "Failed" | "Didn't finish";
  recoveryWord: "Confirmed" | "Not confirmed" | "Not needed";
  runningVersion?: string;
  failedVersion?: string;
  data: string;
  problem?: string;
  steps: OperationStep[];
};

export type UndoOutcome = {
  kind: "undo";
  title: string;
  runningVersion?: string;
  data: string;
  problem?: string;
  steps: OperationStep[];
};

export type AppResult = FailedUpdateOutcome | UndoOutcome;

/** An update that ended without a working new version, whether it failed or was interrupted. */
export function isFailedUpdate({ action, status }: Operation): boolean {
  return (
    action === "update" && (status === "failed" || status === "interrupted")
  );
}

/** Results that belong above the state and its retry or action buttons. */
export function showsResultFirst(operation: Operation): boolean {
  return isFailedUpdate(operation) || operation.action === "undo";
}

export function resultOf(
  operation: Operation,
  app: App,
): AppResult | undefined {
  if (isFailedUpdate(operation)) return failedUpdateOutcome(operation, app);
  if (operation.action === "undo") return undoOutcome(operation, app);
  return undefined;
}

function failedUpdateOutcome(
  operation: Operation,
  app: App,
): FailedUpdateOutcome {
  const recovery = recoveryOf(operation);
  const running = recovery === "not-confirmed" ? [] : runningVersionsOf(app);
  const runningVersion = formatVersions(running);
  const failedVersion = formatVersions(failedVersionsOf(app, operation));
  const updateWord =
    operation.status === "interrupted" ? "Didn't finish" : "Failed";
  const prefix =
    operation.status === "interrupted"
      ? "Update didn't finish."
      : "Update failed.";
  const subject =
    runningVersion && running.length === 1
      ? `${app.name} ${runningVersion}`
      : app.name;
  const title =
    recovery === "confirmed"
      ? app.state === "running"
        ? `${prefix} ${subject} is running again.`
        : app.state === "stopped"
          ? `${prefix} ${subject} is back and stopped.`
          : `${prefix} ${subject} is back.`
      : recovery === "not-confirmed"
        ? `${prefix} Recovery isn't confirmed.`
        : app.state === "running"
          ? `${prefix} ${subject} is still running.`
          : `${prefix} ${app.name} wasn't changed.`;
  return {
    kind: "failed-update",
    title,
    updateWord,
    recoveryWord: recoveryWords[recovery],
    ...(runningVersion && { runningVersion }),
    ...(failedVersion && { failedVersion }),
    data: dataWords[recovery],
    ...(operation.problem && { problem: operation.problem }),
    steps: operation.steps,
  };
}

function undoOutcome(operation: Operation, app: App): UndoOutcome {
  const runningVersion = formatVersions(runningVersionsOf(app));
  return {
    kind: "undo",
    title: describeChangeHere(operation),
    ...(runningVersion && { runningVersion }),
    data:
      operation.status === "succeeded"
        ? "Restored from the saved state."
        : "Not confirmed.",
    ...(operation.problem && { problem: operation.problem }),
    steps: operation.steps,
  };
}

export const recoveryWords: Record<
  RecoveryState,
  FailedUpdateOutcome["recoveryWord"]
> = {
  confirmed: "Confirmed",
  "not-confirmed": "Not confirmed",
  "not-needed": "Not needed",
};

export const dataWords: Record<RecoveryState, string> = {
  confirmed: "Restored from before the update.",
  "not-confirmed": "Not confirmed.",
  "not-needed": "Not changed.",
};

function recoveryOf(operation: Operation): RecoveryState {
  const recovery = appRecovery(operation);
  if (recovery === "restored") return "confirmed";
  return recovery === "unconfirmed" ? "not-confirmed" : "not-needed";
}

/** The unique image versions that the app reports now. */
export function runningVersionsOf({ services }: App): string[] {
  const versions = services.flatMap(({ image, state }) => {
    if (state !== "running") return [];
    const { version } = readImage(image);
    return version ? [version] : [];
  });
  return [...new Set(versions)];
}

/** The versions of the update that failed, from its title or a recorded failed proposal. */
export function failedVersionsOf(
  { updates }: Pick<App, "updates">,
  { title }: Pick<Operation, "title">,
): string[] {
  const fromTitle = title.match(/^Update .+ to (.+)$/)?.[1];
  if (fromTitle) {
    return unique(fromTitle.split(/,\s*/).map((one) => one.trim()));
  }
  const failed = updates?.find(
    ({ failedBefore, settings }) => failedBefore && !settings,
  );
  return failed ? unique(failed.changes.map(({ to }) => to)) : [];
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

function formatVersions(versions: string[]): string | undefined {
  return versions.length > 0 ? versions.join(", ") : undefined;
}
