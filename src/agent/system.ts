import type { Job, UpdatesReport } from "./protocol.ts";

/** Tells what a job does now, for example "Downloading the new version". */
export type Step = (title: string, recovery?: Job["recovery"]) => void;

/** An error whose message is written for the person who uses SnakeDen. */
export class AgentProblem extends Error {
  override name = "AgentProblem";
}

/**
 * How the system of a machine is updated. Each method that changes something throws an `AgentProblem`
 * when it couldn't. Nothing here restarts the machine.
 */
export interface SystemUpdater {
  /** What waits now. With `refresh`, it first asks the place where updates come from. */
  findUpdates(refresh: boolean): Promise<UpdatesReport>;
  /** Installs the updates that `seen` names. It first looks for them again, and refuses when they changed. */
  install(seen: string, step: Step): Promise<void>;
  /** Since when a restart is needed, as an ISO date. */
  restartNeededSince(): Promise<string | undefined>;
  /** The system before the last update. Missing when the machine can't go back. */
  previous(): Promise<{ id: string; name: string } | undefined>;
  /** Makes the one before run after the next restart. */
  goBack(seen: string, step: Step): Promise<void>;
}
