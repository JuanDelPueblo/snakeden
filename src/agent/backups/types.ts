import type { AppResult } from "../apps/types.ts";
import { AgentProblem, type Step } from "../system.ts";

/** An error whose message is written for the person who uses SnakeDen. It never holds a secret. */
export class BackupProblem extends AgentProblem {
  override name = "BackupProblem";
}

/**
 * The backup isn't quite what was there when it was made, for example because some files couldn't be read.
 * Whoever wants it anyway says so with the same words.
 */
export class BackupDiffers extends BackupProblem {
  override name = "BackupDiffers";
  readonly difference: string;

  constructor(difference: string) {
    super(`${difference} Restore it only if you have nothing better.`);
    this.difference = difference;
  }
}

export type VmCopySnapshot = { name: string; guid: string; at: string };

export type VmCopiesInfo = {
  /** The configured disk of the VM, which the copies are of. */
  disk: string;
  /** The configured dataset that holds the copies. */
  to: string;
  copies: VmCopySnapshot[];
};

export type VmCopyRestore = {
  /** The configured original disk, as the person saw it. */
  source: string;
  /** The configured dataset that holds the copies, as the person saw it. */
  to: string;
  snapshot: string;
  guid: string;
  /** The new disk. The original disk and the copies stay as they are. */
  disk: string;
};

/**
 * Backs up this machine to the targets in its machine.toml, and brings things back. Everything that takes
 * long throws a `BackupProblem` when it couldn't do its work. Targets are named as in machine.toml.
 *
 * Only one process may have one, because it keeps in memory what is busy.
 */
export interface Backups {
  /**
   * Clears away what an interruption has left: programs, snapshots, mounted disks and half restored files.
   * To call once at the start, after `recover` of the app engine and before anything else.
   */
  recover(): Promise<void>;

  /** How all backups are, from what this machine remembers. It asks no target. */
  report(): Promise<BackupsReport>;
  /**
   * Does what is due, notices disks that somebody plugs in, and tells the new report each time something
   * in it has changed, until `signal` ends it.
   */
  watch(
    tell: (report: BackupsReport) => void,
    signal: AbortSignal,
  ): Promise<void>;

  /** Backs up everything that goes to a target now. */
  backUp(target: string, step?: Step): Promise<BackupResult>;
  /** Copies the disk of a VM to its other pool now. */
  copyVm(vm: string, step?: Step): Promise<void>;
  /** The copies of the disk of a VM, and the settings that they belong to. */
  listVmCopies(vm: string): Promise<VmCopiesInfo>;
  /** Restores one copy to a new disk. The original disk and the copies stay as they are. */
  restoreVmCopy(vm: string, request: VmCopyRestore, step?: Step): Promise<void>;
  /** Ends what runs for a target. What was uploaded so far isn't lost. */
  stop(target: string): Promise<void>;
  /** Reads all data of a target again and compares it with what was written. */
  check(target: string, step?: Step): Promise<void>;
  /**
   * Takes what is damaged out of a target, so that new backups can be trusted again. Old backups lose the
   * files that are damaged. Then it backs up everything.
   */
  repair(target: string, step?: Step): Promise<BackupResult>;
  /**
   * Deletes backups that are dated in the future. They would hide the newer ones, and no rule for old
   * backups fits them. An alert names them.
   */
  removeFuture(target: string, backups: string[], step?: Step): Promise<void>;
  /** Restores something to a place where nobody uses it, compares it, and throws it away. */
  testRestore(target: string, step?: Step): Promise<TestResult>;

  /** What can be restored, asked from each target. */
  list(filter?: { target?: string; item?: Item }): Promise<TargetBackups[]>;
  /** What is in a folder of a backup. The empty path is the top. */
  browse(target: string, backup: string, path: string): Promise<BackupEntry[]>;
  /** Puts a file or folder next to where it was, with the date in its name. It replaces nothing. */
  restoreFiles(
    from: { target: string; backup: string; path: string },
    step?: Step,
  ): Promise<{ path: string }>;
  /**
   * Puts the data of an app back, also of one that isn't here any more. The app gets a snapshot first, so
   * this can be undone, and goes back by itself when it doesn't work with the old data. It throws a
   * `BackupDiffers` before it changes anything, unless `accepts` has the same difference.
   */
  restoreApp(
    from: {
      target: string;
      backup: string;
      /** The version of the app to run with it: the one of now, or the one that has written the data. */
      version?: "now" | "then";
      accepts?: string;
    },
    step?: Step,
  ): Promise<AppResult>;
  /**
   * After a new installation: gets the newest backup of each app that Git has for this machine and that
   * isn't deployed yet, and deploys it. It can be called again to go on after an interruption.
   */
  restoreMachine(target: string, step?: Step): Promise<MachineRestore>;

  /**
   * Ends what runs, and refuses anything new until the answer is called. For an update or a restart of
   * the system. What was interrupted starts again by itself.
   */
  hold(): Promise<() => void>;
}

/** What is backed up as one. */
export type Item =
  | { kind: "app"; app: string }
  | { kind: "folder"; path: string }
  /** The files that make this machine the one that the den knows. */
  | { kind: "machine" };

export type BackupsReport = {
  /** Why there are no backups at all, although machine.toml asks for them. */
  problem?: string;
  targets: TargetReport[];
  /** Everything that could be lost, also what has no backup. */
  items: ItemReport[];
  vms: VmReport[];
};

export type TargetReport = {
  name: string;
  kind: "rclone" | "rest" | "folder" | "disk";
  /** What runs now. */
  busy?: { step: string; startedAt: string };
  /** ISO date. The last time that everything was backed up without a problem. */
  goodAt?: string;
  last?: BackupResult;
  /** ISO date. Missing for a disk that somebody has to plug in. */
  nextAt?: string;
  /** Only for a disk: whether it's plugged in, and when it was last. */
  disk?: { isThere: boolean; seenAt?: string; mayBeRemoved: boolean };
  /** What the backups take there. */
  bytes?: number;
  /** Where the machine can see it. */
  freeBytes?: number;
  checkedAt?: string;
  test?: TestResult;
  alerts: BackupAlert[];
};

export type BackupAlert = {
  kind: "late" | "failed" | "damaged" | "test" | "away" | "clock";
  /** What is wrong and what to do, in sentences for people. */
  text: string;
  /** Those that `removeFuture` takes. */
  backups?: string[];
};

/** Where an item is in the backup that runs to one target. "uploaded" isn't good yet. */
export type ItemRun = {
  state: "waiting" | "uploading" | "uploaded" | "failed";
  /** Only while it's uploaded, from the moment on when restic says it. */
  percent?: number;
};

export type ItemReport = {
  item: Item;
  name: string;
  /** The newest good backup in each target that it goes to, and what runs there now. */
  backups: { target: string; at?: string; bytes?: number; run?: ItemRun }[];
  /** Its app.toml says that it needs none. */
  isLeftOut?: true;
  /** Why it can't be saved now. */
  problem?: string;
  /** What isn't in the backups, although somebody may think so. */
  note?: string;
};

export type VmReport = {
  name: string;
  busy?: { step: string; startedAt: string };
  goodAt?: string;
  nextAt?: string;
  problem?: string;
};

export type BackupResult = {
  id: string;
  target: string;
  /** ISO dates */
  startedAt: string;
  endedAt: string;
  /** Everything was saved, and the target has all that it should have. */
  succeeded: boolean;
  /** Somebody or a restart has ended it, so it says nothing about the target. */
  interrupted?: true;
  /** Why it failed. In a success, what else there is to know. */
  message?: string;
  items: {
    item: Item;
    /** The id of the backup. Missing when there is none. */
    backup?: string;
    /** How large it is, and how much of it was new. */
    bytes?: number;
    addedBytes?: number;
    problem?: string;
    /** What isn't in it, although somebody may think so. */
    note?: string;
  }[];
};

export type TestResult = {
  at: string;
  succeeded: boolean;
  item: Item;
  backup: string;
  /** What was compared, or what differs. */
  message: string;
};

export type TargetBackups = {
  target: string;
  /** Why it can't be asked now. */
  problem?: string;
  /** Newest first. */
  backups: ListedBackup[];
};

export type ListedBackup = {
  id: string;
  /** ISO date */
  at: string;
  item: Item;
  bytes?: number;
  files?: number;
  /** Some files couldn't be read at that time, or were taken out by a repair. */
  isIncomplete?: true;
  /** Dated later than now, so nobody knows how old it really is. */
  isFromFuture?: true;
};

export type BackupEntry = {
  name: string;
  kind: "file" | "folder" | "other";
  bytes?: number;
  changedAt?: string;
};

export type MachineRestore = {
  apps: {
    app: string;
    /** With "incomplete", there are only backups that `restoreApp` asks about. */
    outcome: "restored" | "no-backup" | "incomplete" | "failed";
    /** Of the backup. */
    at?: string;
    message?: string;
  }[];
  /** Files of the machine itself that were missing and are back. */
  files: string[];
};

/** The files of this machine in the config repo that are about backups, as Git has them. */
export type BackupFiles = {
  machineToml?: string;
  /** backup.env, encrypted. */
  secrets?: string;
  /** backup/rclone.conf, encrypted. */
  rclone?: string;
};
