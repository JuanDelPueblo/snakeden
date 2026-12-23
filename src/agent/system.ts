import type { UpdatesReport } from "./protocol.ts";

/** Tells what a job does now, for example "Installing 12 updates". */
export type Step = (title: string) => void;

/** An error whose message is written for the person who uses SnakeDen. */
export class HelperProblem extends Error {
  override name = "HelperProblem";
}

/**
 * How the system of a machine is updated. Everything else in the helper works the same on all of them.
 * Each method that changes something throws a `HelperProblem` when it couldn't.
 */
export interface SystemUpdater {
  readonly kind: "packages" | "image";
  /** What waits now. With `refresh`, it first asks the places where updates come from. */
  findUpdates(refresh: boolean): Promise<UpdatesReport>;
  /** Looks for updates again first, and refuses when they aren't those that `seen` names. */
  install(seen: string, step: Step): Promise<void>;
  /** Since when a restart is needed, as an ISO date. */
  restartNeededSince(): Promise<string | undefined>;
  /** The system before the last update. Missing when the machine can't go back. */
  previous?(): Promise<{ id: string; name: string } | undefined>;
  /** Makes the one before run after the next restart. */
  goBack?(seen: string, step: Step): Promise<void>;
}
