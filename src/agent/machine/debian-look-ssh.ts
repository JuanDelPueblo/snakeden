import { readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isMissing } from "../disks.ts";
import type { Run } from "../run.ts";
import { leftSshLines } from "./debian-change-ssh.ts";
import { mustKeep } from "./debian-look.ts";
import type { DebianWant } from "./debian-types.ts";
import { type Paths, readOptional } from "./files.ts";
import type { Found } from "./plan.ts";
import { MachineProblem } from "./types.ts";

/** Where the accounts of the machine are. Tests have their own. */
export type SshPaths = Pick<Paths, "etc"> & { root: string };

/**
 * Compares what really counts for SSH, whichever file says it. `canChange` is whether somebody could make
 * the changes from here.
 */
export async function lookAtSsh(
  { ssh }: DebianWant,
  run: Run,
  paths: SshPaths,
  canChange: boolean,
): Promise<Found> {
  const found: Found = { changes: [], problems: [] };
  const { passwordLogin, rootLogin } = ssh ?? {};
  const left = canChange ? leftSshLines(paths.etc, ssh) : [];
  if (left.length > 0) {
    found.changes.push({
      title: "Remove SSH settings of SnakeDen",
      details: [
        `machine.toml doesn't have these any more: ${left.join(", ")}.`,
        "The other SSH settings of this machine count again then.",
      ],
      warning: `They can let in passwords or root. ${mustKeep}`,
    });
  }
  if (passwordLogin === undefined && rootLogin === undefined) return found;
  const settings = await readSettings(run);
  if (!settings) {
    // Nobody can sign in, which is what "false" asks for.
    if (passwordLogin || rootLogin) {
      found.problems.push(
        'The SSH server isn\'t installed. Add "openssh-server" to packages.',
      );
    }
    return found;
  }

  const takesPasswords = canUsePassword(settings);
  const root = settings.get("permitrootlogin");
  const takesRoot = root !== "no" && root !== "forced-commands-only";
  const add = (title: string, details: string[], warning?: string) =>
    found.changes.push({
      title,
      ...(details.length > 0 && { details }),
      ...(canChange && {
        warning: [warning, mustKeep].filter(Boolean).join(" "),
      }),
    });

  if (passwordLogin === false && takesPasswords) {
    const staysRoot = rootLogin ?? takesRoot;
    add(
      "Turn off SSH sign-in with a password",
      ["Only keys work then."],
      hasKey(settings, paths, staysRoot)
        ? undefined
        : "SnakeDen found no SSH key for a user of this machine, so nobody could sign in over SSH. Add a key first.",
    );
  }
  if (passwordLogin === true && !takesPasswords) {
    add("Turn on SSH sign-in with a password", []);
  }
  if (rootLogin === false && root !== "no") {
    add(
      "Turn off SSH sign-in as root",
      [],
      takesRoot
        ? "Make sure that another user can sign in and become root."
        : undefined,
    );
  }
  if (rootLogin === true && !takesRoot) {
    add("Turn on SSH sign-in as root", []);
  }

  const exceptions = looserMatches(paths.etc, { passwordLogin, rootLogin });
  found.problems.push(
    ...exceptions.map(
      ({ file, line, text }) =>
        `${file}, line ${line}, has "${text}" in a Match block, which goes against [ssh] in machine.toml for some sign-ins. Remove it there.`,
    ),
  );
  return found;
}

/**
 * What sshd makes of all its files, for everybody that no Match block is about. Undefined when it isn't
 * installed.
 */
async function readSettings(
  run: Run,
): Promise<Map<string, string> | undefined> {
  const noFolder = "Missing privilege separation directory";
  let result: Awaited<ReturnType<Run>>;
  try {
    result = await run(["/usr/sbin/sshd", "-T"]);
    // The folder is gone while the service is off, also when a socket starts it for each visitor. This one
    // says the same without that folder, but only newer versions have it.
    if (result.error.includes(noFolder)) {
      const other = await run(["/usr/sbin/sshd", "-G"]);
      if (other.code === 0) result = other;
    }
  } catch (error) {
    if (isMissing(error)) return undefined;
    console.error("Couldn't run sshd:", error);
    throw new MachineProblem(
      "Couldn't read the settings of SSH. sshd took too long.",
    );
  }
  const { code, out, error } = result;
  if (code !== 0 && error.includes(noFolder)) {
    throw new MachineProblem(
      "The SSH server is off, so its settings can't be compared.",
    );
  }
  if (code !== 0) {
    const reason = error.trim().split("\n").at(-1)?.slice(0, 300);
    throw new MachineProblem(
      `Couldn't read the settings of SSH. sshd says: ${reason}`,
    );
  }
  return new Map(
    out.split("\n").map((line) => {
      const [key = "", ...value] = line.split(" ");
      return [key, value.join(" ")];
    }),
  );
}

/** PAM can ask for the password through "keyboard-interactive" too. */
function canUsePassword(settings: Map<string, string>): boolean {
  const isOn = (key: string) => settings.get(key) === "yes";
  const open = [
    ...(isOn("passwordauthentication") ? ["password"] : []),
    ...(isOn("kbdinteractiveauthentication") && isOn("usepam")
      ? ["keyboard-interactive"]
      : []),
  ];
  const methods = settings.get("authenticationmethods") ?? "any";
  if (methods === "any") return open.length > 0;
  // Each word is a way in, and all of its parts are needed. A password next to a key isn't enough alone.
  return methods
    .split(" ")
    .some((way) =>
      way.split(",").every((part) => open.includes(part.split(":")[0]!)),
    );
}

/** Whether somebody could sign in with a key. Root only counts when it may. */
function hasKey(
  settings: Map<string, string>,
  { etc, root }: SshPaths,
  mayBeRoot: boolean,
): boolean {
  // Then the keys can be anywhere.
  if ((settings.get("authorizedkeyscommand") ?? "none") !== "none") return true;
  const patterns = settings.get("authorizedkeysfile")?.split(" ") ?? [];
  const users = (readOptional(join(etc, "passwd")) ?? "")
    .split("\n")
    .map((line) => line.split(":"))
    .filter(
      ([name, , , , , , shell = ""]) =>
        name && !/\/(nologin|false|sync)$/.test(shell),
    );
  return users.some(([name = "", , uid = "", , , home = ""]) => {
    if (uid === "0" && !mayBeRoot) return false;
    return patterns.some((pattern) => {
      const path = pattern
        .replaceAll("%h", home)
        .replaceAll("%u", name)
        .replaceAll("%U", uid)
        .replaceAll("%%", "%");
      const file = join(root, path.startsWith("/") ? path : join(home, path));
      return readQuietly(file)
        .split("\n")
        .some((line) => /^\s*[^\s#]/.test(line));
    });
  });
}

type Exception = { file: string; line: number; text: string };

/** Lines in Match blocks that let in somebody whom machine.toml doesn't want. `sshd -T` leaves them out. */
function looserMatches(
  etc: string,
  {
    passwordLogin,
    rootLogin,
  }: { passwordLogin?: boolean; rootLogin?: boolean },
): Exception[] {
  const isLooser = (key: string, value: string) =>
    (passwordLogin === false &&
      /^(password|kbdinteractive|challengeresponse)authentication$/.test(key) &&
      value === "yes") ||
    (rootLogin === false && key === "permitrootlogin" && value !== "no");
  const found: Exception[] = [];
  const seen = new Set<string>();
  const read = (path: string, isInMatch: boolean) => {
    if (seen.has(path)) return;
    seen.add(path);
    let isMatch = isInMatch;
    for (const [index, text] of readQuietly(path).split("\n").entries()) {
      const words = text.trim().split(/[\s=]+/);
      const key = words[0]!.toLowerCase();
      const value = words[1]?.replaceAll('"', "").toLowerCase() ?? "";
      if (key === "match") isMatch = value !== "all" || isInMatch;
      if (key === "include") {
        for (const one of words.slice(1)) {
          for (const file of filesOf(one, etc)) read(file, isMatch);
        }
      }
      if (isMatch && isLooser(key, value)) {
        const file = join("/etc", path.slice(etc.length));
        found.push({ file, line: index + 1, text: text.trim() });
      }
    }
  };
  read(join(etc, "ssh/sshd_config"), false);
  return found;
}

/** The files that a pattern in Include means, in the order of sshd. */
function filesOf(pattern: string, etc: string): string[] {
  const plain = pattern.replaceAll('"', "");
  const path = plain.startsWith("/etc/")
    ? join(etc, plain.slice(5))
    : plain.startsWith("/")
      ? plain
      : join(etc, "ssh", plain);
  if (!/[*?[]/.test(basename(path))) return [path];
  const glob = new Bun.Glob(basename(path));
  try {
    return readdirSync(dirname(path))
      .filter((name) => glob.match(name))
      .sort()
      .map((name) => join(dirname(path), name));
  } catch {
    return [];
  }
}

/** Nothing for a file that isn't there, or that is something else. */
function readQuietly(path: string): string {
  try {
    return readOptional(path) ?? "";
  } catch {
    return "";
  }
}
