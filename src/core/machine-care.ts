import type { Den } from "./den.ts";
import type { Progress } from "./drivers.ts";
import type { App } from "./types.ts";

/** What the den can do with the machines themselves. */
export interface MachineCare {
  /** Called once, when the den has started. From here on it may add drivers and start operations. */
  start(den: Den, signal: AbortSignal): void;

  /**
   * Prepares for a machine to join. `name` is that of a new one, or `id` that of a machine that has to be
   * set up again. Throws a `Problem` when the name is taken. A new invitation ends the one before for the
   * same machine.
   */
  invite(machine: { name: string } | { id: string }): Invitation;

  /** Each of these throws a `Problem` when the picture that the person saw is out of date. */
  findUpdates(id: string): Promise<void>;
  /** `seen` is the id of `SystemUpdates.available`. The machine then has it, and still runs the old one. */
  downloadUpdate(id: string, seen: string, progress: Progress): Promise<void>;
  /**
   * Ends when the machine is back and all of these apps run again. With `update`, the id of
   * `SystemUpdates.available`, it comes back with that version.
   */
  restart(
    id: string,
    /** `MachineSystem.bootId` */
    seen: string,
    /** The ids of the apps that run now. */
    apps: string[],
    progress: Progress,
    update?: string,
  ): Promise<void>;
  /** Ends when the test has begun, because a long one can take a day. */
  testDisk(id: string, disk: string, length: "short" | "long"): Promise<void>;
  /** To the system before, which is still there. Both this and `switchTo` pause updates. */
  goBack(id: string, seen: string, progress: Progress): Promise<void>;
  /** To one of `SystemUpdates.versions`. */
  switchTo(id: string, version: string, progress: Progress): Promise<void>;
  /** `seen` is `DebianUpdates.id`. Only for a machine with its own Debian. It never restarts. */
  installUpdates(id: string, seen: string, progress: Progress): Promise<void>;
  resumeUpdates(id: string, progress: Progress): Promise<void>;
  /** How a file of `MachineSystem.changedFiles` differs, as a unified diff without its head. */
  showFile(id: string, file: string): Promise<string>;
  updateAgent(id: string, progress: Progress): Promise<void>;
  /** Whoever calls it has made sure that no app runs there. */
  remove(id: string, progress: Progress): Promise<void>;
  /**
   * For a machine that can't be trusted anymore, whatever runs there. It is locked out at once, and every
   * change on it ends.
   */
  expel(id: string): void;

  /** Gives all machines another token for the config repo, at once and until the den ends. */
  renewRepoToken(token: string): void;

  /** The machine that this den runs on, once that has said so. */
  ownMachine(): string | undefined;
  /** What the home den needs to know these machines too. */
  trusted(): TrustedMachine[];
  /** Tells every machine whom else it may trust, or nobody. `uses` leaves machines out. */
  trustHome(
    den: { url: string; denKey: string } | undefined,
    uses: (id: string) => boolean,
  ): void;
  /** Calls back for each machine that is taken off the list, however that happens. */
  whenRemoved(listener: (id: string) => void): void;
  /** For a home den: from now on, its machines are these. */
  follow(machines: TrustedMachine[]): void;
}

export type TrustedMachine = {
  id: string;
  name: string;
  /** The public half of the key of its agent. */
  agentKey: string;
};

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
};
