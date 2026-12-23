import { readFileSync, rmSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { writeSafely } from "../store.ts";

/** Where things are on the machine. Tests have their own places. */
export const systemPaths = {
  /** What the agent keeps. */
  data: "/var/lib/snakeden/machine",
  etc: "/etc",
  /** What the image had in /etc before anybody changed it. */
  untouched: "/usr/etc",
  run: "/run",
  sys: "/sys",
  dev: "/dev",
  mnt: "/mnt",
  incus: "/run/incus/unix.socket",
};
export type Paths = typeof systemPaths;

const mark = "SnakeDen writes this file";
/** For every kind of file here, a line with # says nothing to the program that reads it. */
export const header = `# ${mark} from machine.toml. Changes made here get lost.\n`;

export type WantedFile = {
  path: string;
  content: string;
  mode: number;
  /** Root, unless something else is said. */
  group?: number;
};

/** Undefined when it isn't there. */
export function readOptional(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export const isOurs = (content: string) => content.includes(mark);

/**
 * Whether the agent may replace a file: it's its own, or it still is as the system brought it, or it
 * says nothing. Whatever a person has written stays.
 */
export function isFree(path: string, paths: Paths): boolean {
  const content = readOptional(path);
  if (content === undefined || isOurs(content)) return true;
  const before = readOptional(join(paths.untouched, relative(paths.etc, path)));
  return (
    content === before ||
    content.split("\n").every((line) => /^\s*(#|$)/.test(line))
  );
}

export function isAsWanted({ path, content, mode, group }: WantedFile) {
  if (readOptional(path) !== content) return false;
  const found = statSync(path);
  return (
    (found.mode & 0o777) === mode &&
    (group === undefined || found.gid === group)
  );
}

export function putFile(wanted: WantedFile): void {
  if (isAsWanted(wanted)) return;
  writeSafely(wanted.path, wanted.content, wanted.mode, wanted.group);
}

export const removeFile = (path: string) => rmSync(path, { force: true });
