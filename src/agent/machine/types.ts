import { AgentProblem, type Step } from "../system.ts";

/** An error whose message is written for the person who uses SnakeDen. It never holds a secret. */
export class MachineProblem extends AgentProblem {
  override name = "MachineProblem";
}

import type { Opened } from "../vm-console.ts";
import type { DebianTrial } from "./debian-types.ts";
import type { Places } from "./places.ts";

/** What a setting is about on the image of SnakeDen, in the order in which they are applied. */
export const imageTopics = [
  "accounts",
  "pools",
  "snapshots",
  "folders",
  "shares",
  "exports",
  "ports",
  "ups",
  "network",
  "vms",
] as const;
/** The same on a machine with its own Debian. */
export const debianTopics = ["packages", "updates", "ssh", "firewall"] as const;
/** They stay on the machine. The den only gets the titles and the texts. */
export const topics = [...imageTopics, ...debianTopics] as const;
export type Topic = (typeof topics)[number];

/**
 * Makes this machine what its machine.toml says. Only one process may have one, because it keeps in
 * memory what is busy.
 */
export interface MachineSettings {
  /** Compares the machine with machine.toml as it is in Git now. It never changes anything. */
  look(): Promise<MachineLook>;
  /**
   * Makes the changes of a look. Refused when what differs isn't exactly that any more. One that fails
   * doesn't keep the others from being made.
   */
  apply(seen: string, step?: Step): Promise<MachineResult>;
  /**
   * Finishes or takes back what was interrupted, unlocks datasets, and then does the same as `repair`.
   * To call once at the start, before the apps.
   */
  recover(step?: Step): Promise<MachineResult>;
  /**
   * Makes the machine again what somebody has agreed to before, for example when a pool is back or the
   * system went back to an older version. It leaves out what could cut off somebody, and what Git doesn't
   * want any more. When the machine is exactly as Git wants it, that counts as agreed.
   */
  repair(step?: Step): Promise<MachineResult>;
  /** Takes the snapshots and starts the checks of pools that are due, and reads the news. */
  tend(): Promise<void>;
  /** Keeps the changes of `MachineState.trial`, which would be undone otherwise. */
  keep(): Promise<void>;
  /** What the machine does now. */
  state(): Promise<MachineState>;
  /**
   * Calls `tend` and `repair` for as long as `signal` lets it, and tells the state each time, also when
   * it's the same.
   */
  watch(
    tell: (state: MachineState) => void,
    signal: AbortSignal,
  ): Promise<void>;
  /** For a VM of machine.toml. It shuts down cleanly, or stays as it is. */
  controlVm(
    name: string,
    action: "start" | "stop" | "restart",
    step?: Step,
  ): Promise<void>;
  /** Saves how the disk of a VM is now. The VM can go on. */
  saveVm(name: string): Promise<void>;
  /** Saves how it is now, and then makes it what it was. The VM is off meanwhile. */
  undoVm(name: string, state: string, step?: Step): Promise<void>;
  deleteVmState(name: string, state: string): Promise<void>;
  /**
   * Deletes a VM that machine.toml doesn't have any more. Its disk goes only when it's named, and only when
   * it's the last one that this VM had.
   */
  deleteVm(name: string, disk?: string): Promise<void>;
  /** What somebody can choose from for something new. */
  findPlaces(): Promise<Places>;
  /** Opens the text console of a VM of machine.toml. Incus answers where it is. */
  openConsole(
    name: string,
    size: { columns: number; rows: number },
  ): Promise<Opened>;
}

export type MachineLook = {
  /** Names exactly these changes, so that nobody agrees to others. */
  id: string;
  /** What Git calls the content of the machine.toml that this is about. */
  file: string;
  /** Empty when the machine is as it should be. */
  changes: Change[];
  /** What a person has to do. The rest works without it. */
  problems: Problem[];
  /** `apply` can't make these changes here. A person has to. */
  isOnlyShown?: true;
};

export type Change = {
  topic: Topic;
  /** For example "Add the user sam". */
  title: string;
  details?: string[];
  /** What stops for a moment, or can't be taken back. */
  warning?: string;
};

export type Problem = { topic: Topic; text: string };

export type MachineResult = {
  /** The titles of the changes that were made. */
  done: string[];
  failed: { topic: Topic; title: string; problem: string }[];
};

export type MachineState = {
  /** Those of machine.toml that aren't there or can't be opened. */
  missingPools: string[];
  shares: {
    name: string;
    path: string;
    users: string[];
    /** Those of them who can change files. */
    writers: string[];
    /** All of them can. An older den only knows this. */
    isWritable: boolean;
    /** Why nobody can use it now. */
    problem?: string;
  }[];
  exports: {
    path: string;
    clients: string[];
    /** All of them as one text. An older den only knows this. */
    client: string;
    user: string;
    isReadOnly?: true;
    problem?: string;
  }[];
  snapshots: SnapshotState[];
  ups?: UpsState;
  vms: VmState[];
  /** What ZFS and the disks have said in the last day, newest first. */
  news: News[];
  /** Changes that are undone unless somebody keeps them. */
  trial?: DebianTrial;
};

export type SnapshotState = {
  dataset: string;
  schedule: string;
  keep: number;
  /** ISO dates */
  lastAt?: string;
  nextAt?: string;
  /** Why the last one failed. */
  problem?: string;
};

export type UpsState = {
  /** For example "APC Back-UPS ES 700G". */
  name?: string;
  power: "outlet" | "battery" | "unknown";
  /** ISO date, since when it runs on battery. */
  since?: string;
  isLow: boolean;
  needsNewBattery: boolean;
  /** In percent. */
  charge?: number;
  runtimeSeconds?: number;
  /** How much of what it can give is used, in percent. */
  load?: number;
  problem?: string;
};

export type VmState = {
  name: string;
  cpus: number;
  /** In MiB. */
  memory: number;
  /** Starts with the machine. */
  autostart: boolean;
  state: "running" | "stopped" | "missing" | "failed" | "unknown";
  /** What the file of its disk takes, when it has one. */
  fileBytes?: number;
  /** Where it can be reached, as far as this machine has heard from it. */
  address?: string;
  network?: VmNetwork;
  /** The snapshots of its disk, newest first. Undefined when its disk can't have any. */
  states?: VmSavedState[];
  /** The path of a file, or the name of a volume. */
  disk?: string;
  problem?: string;
};

export type VmNetwork = {
  cards: {
    /** The name in the VM, or the one in Incus when nobody knows that. */
    name: string;
    mac: string;
    /** The bridge or network that it's connected to, such as "br0". */
    network?: string;
    /** That is the network at home, and not one inside of the machine. */
    isHome?: true;
    /** Missing while the VM is off. */
    isUp?: boolean;
    /** The one that is best to use comes first. */
    addresses: string[];
  }[];
  /** What else the VM is connected with, such as Tailscale. */
  others: { name: string; addresses: string[] }[];
  /** Whether the agent of Incus answers in the VM. Missing while the VM is off. */
  hasTools?: boolean;
  /** Only when it has none now. */
  lastAddress?: string;
};

export type VmSavedState = {
  id: string;
  /** ISO date */
  at: string;
  /** Saved by itself, before the VM went back to an older one. */
  isBeforeUndo?: true;
};

export type News = {
  /** ISO date */
  at: string;
  about: "pool" | "disk";
  /** The name of the pool, or of the disk without "/dev/". */
  name: string;
  /** A sentence for people. */
  text: string;
  isUrgent: boolean;
  /** What was wrong before with the same pool is over. */
  isGood?: true;
};

// Inside of this folder.

/** A change and how to make it. A second time it does no harm. */
export type Planned = Omit<Change, "topic"> & {
  /** Everything that somebody agrees to, when the title and the details don't say all of it. */
  exact?: unknown;
  /** Never made without somebody who has agreed to it in this moment. */
  needsPerson?: true;
  /**
   * What it makes possible only shows afterwards, for example the pools once ZFS is there. Whoever agrees to
   * this one agrees to that part of machine.toml too.
   */
  opens?: true;
  /**
   * What can take long and changes nothing yet, such as a download. It goes on next to everything else, and
   * never fails: `make` says what went wrong.
   */
  prepare?: (step: Step) => Promise<void>;
  make: (step: Step) => Promise<void>;
};

export type Findings = { changes: Planned[]; problems: string[] };
