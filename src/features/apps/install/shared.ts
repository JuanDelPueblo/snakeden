import type { Machine } from "../../../core/types.ts";

/** What the browser and the den say to each other about installing and removing. */

/** Why a machine that was added here can't get apps yet. Others are ready, or never will be. */
export function whyNotReady({
  name,
  joined,
  capabilities,
  canGetApps,
}: Machine): string | undefined {
  if (!joined || capabilities.includes("apps")) return undefined;
  return canGetApps
    ? `${name} can't run apps yet. Open its page and choose "Set up apps".`
    : `${name} isn't ready for apps yet. Try again in a few minutes.`;
}

export type CatalogEntry = {
  /** The name of its folder in `templates`. */
  id: string;
  name: string;
  description: string;
  group: string;
  /** A full address of an image. */
  icon?: string;
  website: string;
  questions: Question[];
};

export type Question = {
  id: string;
  kind: "folder" | "text" | "password" | "choice" | "time-zone";
  label: string;
  hint?: string;
  default?: string;
  options?: { value: string; label: string }[];
  optional?: boolean;
};

/** What the den proposes for a machine. */
export type InstallForm = {
  /** Why nothing can be installed there now, in words for people. */
  problem?: string;
  /** Names that can't be used. */
  takenNames: string[];
  /** The host names at which other apps are reached, whatever machine they are on. */
  takenAddresses: string[];
  /**
   * "name" when apps on this machine have addresses such as "films.example.com", and "number" when a new
   * app is reached at the machine's own address with a number behind it.
   */
  address: "name" | "number";
  /** What such a name ends with, for example "example.com". */
  domain?: string;
  /** The machine's own address, where another app has shown it. */
  machineAddress?: string;
  /** Where data can go, the best place first. With one place there is nothing to choose. */
  places: { id: string; path: string; freeBytes?: number }[];
};

export type InstallRequest = {
  machine: string;
  /** Lower case with dashes, for example "jellyfin". */
  name: string;
  /** One of the two. */
  template?: string;
  compose?: string;
  /** By the id of the question. For a Compose file of one's own, by the name of the missing value. */
  answers: Record<string, string>;
  /** A host name such as "films.example.com", or the machine's own address. */
  address: string;
  /** Behind the machine's own address. */
  number?: number;
  /** Only for a Compose file of one's own: the part that people open, and where it listens. */
  opens?: { service: string; port: number };
  /** The id of one of the `places`, or a folder that someone typed. */
  place: string;
  /** That of the browser. Without it, the app gets the one of the den. */
  timeZone?: string;
};

export type InstallPlan = {
  /** Names exactly this plan. */
  id: string;
  /** The files in Git, with their whole text. */
  files: { path: string; text: string; isNew: boolean; diff?: string }[];
  /** The folder with the app's data. */
  dataPath?: string;
  /** Data and passwords from an app of this name that was removed. */
  usesKept: boolean;
  /** The names of the passwords that are made or stored. Never a value. */
  secrets: string[];
  url?: string;
  /** What the person should know before, for example that a folder isn't part of the app's data. */
  notes: string[];
};

/** Goes on with an install or a removal. `answers` has what `Install.needs` asked for. */
export type ContinueRequest = { id: string; answers?: Record<string, string> };

/** One wrong answer. `field` is a key of the request or the id of a question. */
export type AnswerMistake = { field: string; line?: number; text: string };

export type Removal = {
  /** Names exactly this. */
  id: string;
  /** What is removed from Git. */
  files: string[];
  data?: {
    /** Undefined when nobody could measure it now. */
    bytes?: number;
    /** Why it can't be deleted here or now. It stays then. Always set without `bytes`. */
    keptBecause?: string;
    /** Where it is, for an app that the den didn't install and forgets afterwards. */
    folders?: string[];
  };
  /** How many stored passwords go with the data. */
  secrets: number;
  /**
   * Set when only data is left that can't be deleted here. The entry can then be forgotten with
   * `POST /api/install/forget`, and this says what stays behind.
   */
  forget?: string;
};
