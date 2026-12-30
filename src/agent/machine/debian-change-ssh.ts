import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Run } from "../run.ts";
import type { DebianWant } from "./debian-types.ts";
import {
  header,
  isFree,
  isOurs,
  type Paths,
  putFile,
  readOptional,
} from "./files.ts";
import { ask, lines, must } from "./programs.ts";
import { MachineProblem } from "./types.ts";

type Want = NonNullable<DebianWant["ssh"]>;
type Settings = Map<string, string[]>;
export type SshOptions = {
  run: Run;
  paths: Pick<Paths, "etc" | "run" | "untouched">;
  /** Where the homes of the accounts are. Tests have their own. */
  root?: string;
};

const sshd = "/usr/sbin/sshd";

/** sshd takes the first value that it reads, so this comes before all others in its folder. */
export const sshFile = (etc: string) =>
  join(etc, "ssh/sshd_config.d/00-snakeden.conf");

/** Each setting with the value that sshd has to end up with. */
export function sshSettings(
  { passwordLogin, rootLogin }: Want,
  rootNow: string | undefined,
): [string, string][] {
  // Root with a key only, unless Debian lets in more already.
  const wide = ["yes", "without-password", "prohibit-password"];
  const root = wide.includes(rootNow ?? "") ? rootNow! : "prohibit-password";
  return [
    ...(passwordLogin === undefined
      ? []
      : ([["PasswordAuthentication", passwordLogin ? "yes" : "no"]] as const)),
    // PAM asks for the password this way too.
    ...(passwordLogin === false
      ? ([["KbdInteractiveAuthentication", "no"]] as const)
      : []),
    ...(rootLogin === undefined
      ? []
      : ([
          [
            "PermitRootLogin",
            rootLogin ? root.replace("without-", "prohibit-") : "no",
          ],
        ] as const)),
  ].map(([name, value]) => [name, value]);
}

/** Lines that SnakeDen has written for a setting that machine.toml doesn't have any more. */
export function leftSshLines(etc: string, want: Want = {}): string[] {
  const text = readOptional(sshFile(etc)) ?? "";
  if (!isOurs(text)) return [];
  return lines(text).filter(
    (line) =>
      (want.passwordLogin === undefined &&
        line.startsWith("PasswordAuthentication ")) ||
      (want.rootLogin === undefined && line.startsWith("PermitRootLogin ")),
  );
}

/** What stands in the way of the change. Nothing has changed yet. */
export async function prepareSsh(
  want: Want,
  options: SshOptions,
): Promise<{ write: () => Promise<void> }> {
  const { run, paths } = options;
  const path = sshFile(paths.etc);
  if (!existsSync(join(paths.run, "sshd"))) {
    // sshd refuses to check anything without this folder, which its service makes.
    mkdirSync(join(paths.run, "sshd"), { recursive: true, mode: 0o755 });
  }
  if (!isFree(path, paths as Paths)) {
    throw new MachineProblem(
      `Somebody has written ${path}. Move that file away, so that SnakeDen can write it.`,
    );
  }
  await must(
    run,
    [sshd, "-t"],
    "The settings of SSH have a mistake already, so they stay as they are.",
  );
  const now = await readSettings(run, []);
  const wanted = sshSettings(want, now.get("permitrootlogin")?.[0]);
  if (want.passwordLogin === false || want.rootLogin === false) {
    await requireWayIn(wanted, options);
  }
  const content =
    header + wanted.map(([name, value]) => `${name} ${value}\n`).join("");
  return {
    async write() {
      putFile({ path, content, mode: 0o644 });
      await must(run, [sshd, "-t"], "SSH doesn't take the new settings.");
      const then = await readSettings(run, []);
      for (const [name, value] of wanted) {
        const found = then.get(name.toLowerCase())?.[0];
        if (found?.replace("without-", "prohibit-") === value) continue;
        const winner = findWinner(name, paths.etc);
        throw new MachineProblem(
          winner === path || !winner
            ? `SSH doesn't read ${path}. Add "Include /etc/ssh/sshd_config.d/*.conf" at the start of ${join(paths.etc, "ssh/sshd_config")}.`
            : `${winner} sets ${name} before SnakeDen's file, and SSH takes the first one. Remove it there.`,
        );
      }
    },
  };
}

/** Uses the new settings. Whoever is signed in stays so. */
export async function loadSsh(run: Run): Promise<void> {
  const show = ["systemctl", "show", "--property=ActiveState", "ssh.service"];
  // With ssh.socket, it runs only once somebody has come, and reads its files then.
  if (!/^ActiveState=active$/m.test((await ask(run, show)) ?? "")) return;
  await must(
    run,
    ["systemctl", "reload", "ssh.service"],
    "Couldn't load the new settings of SSH.",
  );
}

async function readSettings(run: Run, more: string[]): Promise<Settings> {
  const out = await must(
    run,
    [sshd, "-T", ...more],
    "Couldn't read the settings of SSH.",
  );
  const settings: Settings = new Map();
  for (const line of lines(out)) {
    const [name = "", ...value] = line.split(" ");
    settings.set(name, [...(settings.get(name) ?? []), value.join(" ")]);
  }
  return settings;
}

/** The first file that has a setting for everybody, in the order in which sshd reads them. */
function findWinner(name: string, etc: string): string | undefined {
  const read = (path: string): string | undefined => {
    for (const line of (readOptional(path) ?? "").split("\n")) {
      const [key = "", ...values] = line.trim().split(/[\s=]+/);
      if (key.toLowerCase() === "match") return undefined;
      if (key.toLowerCase() === name.toLowerCase()) return path;
      if (key.toLowerCase() !== "include") continue;
      for (const pattern of values) {
        for (const file of filesOf(pattern.replaceAll('"', ""), etc)) {
          const found = read(file);
          if (found) return found;
        }
      }
    }
    return undefined;
  };
  return read(join(etc, "ssh/sshd_config"));
}

function filesOf(pattern: string, etc: string): string[] {
  const path = pattern.startsWith("/etc/")
    ? join(etc, pattern.slice(5))
    : pattern.startsWith("/")
      ? pattern
      : join(etc, "ssh", pattern);
  if (!existsSync(dirname(path))) return [];
  const glob = new Bun.Glob(basename(path));
  return readdirSync(dirname(path))
    .filter((name) => glob.match(name))
    .sort()
    .map((name) => join(dirname(path), name));
}

// Who can still sign in

type Account = {
  name: string;
  uid: number;
  gid: string;
  home: string;
  hasPassword: boolean;
};

/** Refuses settings with which nobody could sign in any more. */
async function requireWayIn(
  wanted: [string, string][],
  options: SshOptions,
): Promise<void> {
  const { run, paths, root = "/" } = options;
  const draft = wanted.flatMap(([name, value]) => ["-o", `${name}=${value}`]);
  const groups = readRows(join(paths.etc, "group"));
  for (const account of accountsOf(paths.etc)) {
    // As it would be for a stranger, because of Match blocks.
    const about = `user=${account.name},host=unknown,addr=192.0.2.1`;
    const settings = await readSettings(run, [...draft, "-C", about]);
    const names = groups
      .filter(
        ([, , gid, members = ""]) =>
          gid === account.gid || members.split(",").includes(account.name),
      )
      .map(([name = ""]) => name);
    if (!isLetIn(account, names, settings)) continue;
    const says = (name: string) => settings.get(name)?.[0];
    if (says("pubkeyauthentication") === "yes") {
      const patterns = (says("authorizedkeysfile") ?? "").split(" ");
      if (patterns.some((one) => hasKey(account, one, root))) return;
    }
    const isAskedForPassword =
      says("passwordauthentication") === "yes" &&
      (account.uid !== 0 || says("permitrootlogin") === "yes");
    if (isAskedForPassword && account.hasPassword) return;
  }
  throw new MachineProblem(
    "Nobody could sign in over SSH any more, because no account that may sign in has an SSH key. Add your key to ~/.ssh/authorized_keys on the machine first.",
  );
}

const readRows = (path: string) =>
  lines(readOptional(path)).map((line) => line.split(":"));

function accountsOf(etc: string): Account[] {
  const passwords = new Map(
    readRows(join(etc, "shadow")).map(([name, hash]) => [name, hash]),
  );
  return readRows(join(etc, "passwd")).flatMap(
    ([name = "", , uid, gid = "", , home = "", shell = ""]) =>
      name && !/\/(nologin|false|sync)$/.test(shell)
        ? {
            ...{ name, uid: Number(uid), gid, home },
            hasPassword: (passwords.get(name) ?? "").startsWith("$"),
          }
        : [],
  );
}

function isLetIn(
  { name, uid }: Account,
  groups: string[],
  settings: Settings,
): boolean {
  if (uid === 0 && settings.get("permitrootlogin")?.[0] === "no") return false;
  const patterns = (key: string) =>
    (settings.get(key) ?? [])
      .flatMap((one) => one.split(" "))
      // The part behind the "@" is where somebody comes from, which nobody knows here.
      .map((one) => one.replace(/(?<=.)@.*/, ""));
  const fits = (names: string[], key: string) =>
    names.some((one) =>
      patterns(key).some((it) => new Bun.Glob(it).match(one)),
    );
  return (
    !fits([name], "denyusers") &&
    !fits(groups, "denygroups") &&
    (patterns("allowusers").length === 0 || fits([name], "allowusers")) &&
    (patterns("allowgroups").length === 0 || fits(groups, "allowgroups"))
  );
}

function hasKey(
  { name, uid, home }: Account,
  pattern: string,
  root: string,
): boolean {
  const path = pattern
    .replaceAll("%h", home)
    .replaceAll("%u", name)
    .replaceAll("%U", `${uid}`)
    .replaceAll("%%", "%");
  if (path === "none" || path === "") return false;
  const file = join(root, path.startsWith("/") ? path : join(home, path));
  try {
    // sshd ignores keys that somebody else could have written.
    const places = [file, dirname(file), join(root, home)];
    const isSafe = places.every((place) => {
      const { mode, uid: owner } = statSync(place);
      return (mode & 0o022) === 0 && [0, uid].includes(owner);
    });
    return isSafe && lines(readOptional(file)).some(isUsableKey);
  } catch {
    return false;
  }
}

/** Not one that only says "Please login as the user debian", as images for the cloud have for root. */
export function isUsableKey(line: string): boolean {
  const [options] = /^.*?(?=(ssh-|ecdsa-|sk-)\S+\s+AAAA)/.exec(line) ?? [];
  return options !== undefined && !/^\s*#|command=/i.test(options);
}
