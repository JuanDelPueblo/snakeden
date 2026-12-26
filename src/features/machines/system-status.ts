import type { MachineSystem, SystemUpdates } from "@/core/types.ts";

/** The one state that the system card leads with, most urgent first. */
export type SystemState =
  | {
      kind: "security-update";
      to: string;
      isDownloaded: boolean;
      isPaused: boolean;
      failedBefore: boolean;
    }
  | { kind: "paused"; runs?: string; newest?: string }
  | { kind: "update-ready"; to: string }
  | { kind: "update-available"; to: string; failedBefore: boolean }
  | { kind: "restart-needed"; since: string }
  | { kind: "updates-refused" }
  | { kind: "updates-failed"; version: string }
  | { kind: "updates-problem"; problem: string }
  | { kind: "current"; runs?: string };

/**
 * A pending security update comes before every other update, and before a plain restart, so that it
 * is never hidden by a calmer status. A pause still stops the install until updates resume.
 */
export function systemState({
  updates = {},
  restartNeededSince,
}: Pick<MachineSystem, "updates" | "restartNeededSince">): SystemState {
  const { available, pausedAt, isRefused, wentBackFrom, problem, runs } =
    updates;
  if (available?.isUrgent) {
    return {
      kind: "security-update",
      to: available.to,
      isDownloaded: !!available.isDownloaded,
      isPaused: pausedAt !== undefined,
      failedBefore: !!available.failedBefore,
    };
  }
  if (pausedAt) {
    return { kind: "paused", runs: runs?.name, newest: available?.to };
  }
  if (available?.isDownloaded) {
    return { kind: "update-ready", to: available.to };
  }
  if (available) {
    return {
      kind: "update-available",
      to: available.to,
      failedBefore: !!available.failedBefore,
    };
  }
  if (restartNeededSince) {
    return { kind: "restart-needed", since: restartNeededSince };
  }
  if (isRefused) return { kind: "updates-refused" };
  if (wentBackFrom) return { kind: "updates-failed", version: wentBackFrom };
  if (problem) return { kind: "updates-problem", problem };
  return { kind: "current", runs: runs?.name };
}

/**
 * Says that there is no newer version without hiding a failed check, a refused update or a version
 * that went back. Those need attention even when no update is waiting.
 */
export function isUpToDate(updates: SystemUpdates | undefined): boolean {
  return (
    updates !== undefined &&
    updates.checkedAt !== undefined &&
    updates.available === undefined &&
    updates.pausedAt === undefined &&
    !updates.problem &&
    !updates.isRefused &&
    !updates.wentBackFrom
  );
}
