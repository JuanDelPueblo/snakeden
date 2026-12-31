import { readFileSync, rmSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { dataFolder, writeSafely } from "../store.ts";
import { MachineProblem } from "./types.ts";

/** Where things are on the machine. Tests have their own places. */
export const systemPaths = {
  /** What the agent keeps. */
  data: join(dataFolder, "machine"),
  etc: "/etc",
  /** What the image had in /etc before anybody changed it. */
  untouched: "/usr/etc",
  run: "/run",
  sys: "/sys",
  dev: "/dev",
  mnt: "/mnt",
  incus: "/run/incus/unix.socket",
  /** The folder of NUT below /etc. */
  ups: "ups",
  /** The service of Samba. */
  samba: "smb.service",
  /** What Debian builds its modules of the kernel with, and where they are then. */
  dkms: "/usr/lib/dkms",
  modules: "/lib/modules",
  /** The scripts that work without the agent. */
  helpers: "/usr/libexec/snakeden",
  /** What lets the packets of VMs through the firewall of Docker. */
  letBridgeThrough: ["/usr/libexec/snakeden/let-bridge-through"],
};
export type Paths = typeof systemPaths;

/** The same on Debian. */
export const debianPaths = {
  untouched: join(systemPaths.data, "untouched"),
  incus: "/var/lib/incus/unix.socket",
  ups: "nut",
  samba: "smbd.service",
  helpers: "/usr/local/lib/snakeden",
  letBridgeThrough: ["/usr/local/lib/snakeden/pools", "bridge"],
} satisfies Partial<Paths>;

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

/**
 * For a value that goes into a file of the system. Whoever reads machine.toml has checked it already. This
 * is for the day when a check has a hole, because a new line would be a new setting for root.
 */
export function inOneLine(value: string): string {
  if (!/[\p{Cc}\u2028\u2029]/u.test(value)) return value;
  throw new MachineProblem(
    "machine.toml has a value with a line break or another character that can't be seen, so nothing was written.",
  );
}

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
