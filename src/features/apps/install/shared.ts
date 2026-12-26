import type { Access, Reach } from "../../../config/access.ts";

/** What the browser and the den say to each other about installing. */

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
  /** What wouldn't work behind a login, in a sentence. */
  loginHint?: string;
  /** It stands in front of the others itself, so nothing can stand in front of it. */
  isLogin?: true;
};

export type Question = {
  id: string;
  kind: "folder" | "text" | "password" | "choice" | "file";
  label: string;
  hint?: string;
  /** "{{lan}}" stands for the address of the machine at home. */
  default?: string;
  /** What a text has to look like. */
  format?: "name" | "email" | "lan";
  /** Only a hash of this password is kept. */
  hash?: "argon2id";
  options?: { value: string; label: string }[];
  /** Without an answer, the app does without what it is about. */
  optional?: true;
  /** An empty text is an answer too. */
  canBeEmpty?: true;
  /** For a folder: the last part of a path that would fit, such as "photos". */
  example?: string;
  /**
   * For a file that may be a folder in truth. Then the answer to `kindOf` its id is "folder", and the
   * app gets one with this name in its data. `default` says what it seems to be.
   */
  orFolder?: string;
};

/** Names the answer that says whether something is a file or a folder. */
export const kindOf = (id: string) => `${id}_kind`;

/** What a machine has already, and what an install there can use. */
export type InstallSite = {
  needsGitHub?: boolean;
  /** Why nothing can be installed there now. */
  problem?: string;
  /** What the person should know before. */
  warning?: string;
  /** Folders of apps that are taken. */
  taken: string[];
  /** The addresses of other apps. */
  hosts: string[];
  /** What the addresses of most apps end with, for example "example.com". */
  domain?: string;
  /** The names of its pools. */
  pools: string[];
  /** The app that can ask for a login first, at addresses below its domain. */
  login?: { name: string; domain: string };
  /** Who gets to Traefik, whatever an app chooses. */
  reach?: Reach;
  /** The address of the machine at home. */
  lan?: string;
};

/** A Compose file that somebody has pasted, once the den has read it. */
export type OwnApp = {
  name: string;
  questions: Question[];
  /** The services that people could open, the best guess first. */
  services: { name: string; port?: number }[];
  /** An address that the file names itself. */
  address?: string;
  changes: Change[];
};

/** What SnakeDen writes differently from what was pasted. */
export type Change = { what: string; why: string };

export type InstallRequest = {
  machine: string;
  /** As people write it, for example "Jellyfin". The name of the folder comes from it. */
  name: string;
  /** One of the two. */
  template?: string;
  compose?: string;
  /** What is in the ".env" next to a pasted file. */
  env?: string;
  /** By the id of the question. */
  answers: Record<string, string>;
  /** A host name such as "films.example.com". */
  address?: string;
  /** Only for a pasted file: the service behind the address, and where it listens. */
  opens?: { service: string; port: number };
  updatesItself: boolean;
  /** Who can open it. Missing when nobody has chosen, and then somebody has to. */
  access?: ChosenAccess;
};

export type ChosenAccess = Exclude<Access, "by-hand">;

export type InstallPlan = {
  /** Names exactly this plan. */
  id: string;
  appId: string;
  name: string;
  url?: string;
  access?: ChosenAccess;
  /** Folders on the pools of the machine that the app uses. */
  folders: string[];
  /** Ports that the machine opens, such as "53/udp". */
  ports: string[];
  /** The names of the passwords. Never a value. */
  secrets: string[];
  updatesItself: boolean;
  changes: Change[];
  /** What the person should know before. */
  warnings: string[];
  files: { path: string; text: string }[];
};

/** One wrong answer. `field` is a key of the request, or the id of a question. */
export type AnswerMistake = { field: string; line?: number; text: string };

/** The name of the folder for an app that people call like this. */
export const folderFor = (name: string): string =>
  name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 40)
    .replace(/^-|-$/g, "");
