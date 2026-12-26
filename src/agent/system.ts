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
  /** When somebody last tried to find updates, as an ISO date. */
  triedAt(): string | undefined;
  /**
   * The version that was downloaded before a restart of the machine, which has lost it. Getting it again
   * takes little. Undefined when there is none, or when it isn't the newest any more.
   */
  lostDownload(): Promise<string | undefined>;
  /** Gets the version that `seen` names onto the disk. The next restart doesn't use it yet. */
  download(seen: string, step: Step, signal?: AbortSignal): Promise<void>;
  /**
   * Makes the version that `seen` names start with the next restart. Unless it was downloaded, it first
   * looks for updates again, and refuses when there is another one.
   */
  install(seen: string, step: Step): Promise<void>;
  /** Since when a restart is needed, as an ISO date. */
  restartNeededSince(): Promise<string | undefined>;
  /** The system before the last update. Missing when the machine can't go back. */
  previous(): Promise<{ id: string; name: string } | undefined>;
  /** Makes the one before run after the next restart, and pauses updates. */
  goBack(seen: string, step: Step): Promise<void>;
  /** The same with one of `UpdatesReport.versions`, which it downloads. */
  switchTo(version: string, step: Step): Promise<void>;
  /** Updates go on. When the machine left their source, the newest version starts with the next restart. */
  resume(step: Step): Promise<void>;
}
