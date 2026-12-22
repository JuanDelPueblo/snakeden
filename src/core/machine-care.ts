import type { Den } from "./den.ts";
import type { Progress } from "./drivers.ts";
import type { App } from "./types.ts";

/** What the den can do with the machines themselves. Without a helper on a machine, most of it isn't possible. */
export interface MachineCare {
  /** Called once, when the den has started. From here on it may add drivers and start operations. */
  start(den: Den, signal: AbortSignal): void;

  /**
   * Prepares for a machine to join. `name` is that of a new one, or `id` that of a machine whose
   * helper is missing or doesn't answer. Throws a `Problem` when the name is taken. A new invitation ends the one before for the same
   * machine.
   */
  invite(machine: { name: string } | { id: string }): Promise<Invitation>;

  /** Each of these throws a `Problem` when the picture that the person saw is out of date. */
  findUpdates(id: string): Promise<void>;
  installUpdates(
    id: string,
    /** `SystemUpdates.id` */
    seen: string,
    progress: Progress,
  ): Promise<void>;
  /** Ends when the machine is back and all of these apps run again. */
  restart(
    id: string,
    /** `MachineSystem.bootId` */
    seen: string,
    /** The ids of the apps that run now. */
    apps: string[],
    progress: Progress,
  ): Promise<void>;
  /** Ends when the test has begun, because a long one can take a day. */
  testDisk(id: string, disk: string, length: "short" | "long"): Promise<void>;
  goBack(id: string, seen: string, progress: Progress): Promise<void>;
  updateHelper(id: string, progress: Progress): Promise<void>;
  /** Only for a machine that was added here. Whoever calls it has made sure that no app runs there. */
  remove(id: string, progress: Progress): Promise<void>;
  /**
   * For a machine that can't be trusted anymore, whatever runs there. It is locked out at once, and every
   * change on it ends. Only then is it taken out everywhere. When that fails, this throws a `Problem` and
   * can be called again. The answer is a sentence about what is left to do.
   */
  expel(id: string): Promise<string | undefined>;
}

/** Whether a restart of its machine stops this app. The question before it and the den count the same. */
export const isUp = ({ state }: Pick<App, "state">) =>
  state !== "stopped" && state !== "unknown";

export type Invitation = {
  /** The id that the machine will have. */
  machineId: string;
  name: string;
  /** What to paste on the machine. It has a key that works once. */
  command: string;
  /** ISO date */
  expiresAt: string;
  /** Why the machine will not be able to run apps, and what to do about it. */
  appsProblem?: string;
};
