import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { lstat, readdir, readFile, readlink } from "node:fs/promises";
import { join } from "node:path";
import { readMachine } from "../config/machine.ts";
import { isOurs, readOptional } from "./machine/files.ts";
import { Memory } from "./machine/memory.ts";
import type { ChangedFile, Report } from "./protocol.ts";
import type { Run } from "./run.ts";
import { shorten } from "./store.ts";
import { AgentProblem } from "./system.ts";

type Files = NonNullable<Report["changedFiles"]>;

/** What the den gets. Whoever has changed more finds the rest with "snakeden changes". */
const mostFiles = 100;
const largestShown = 64 * 1024;
/** Nobody changes these files often, and thousands are compared. */
const freshMs = 10 * 60_000;

/** What every machine writes for itself, or was told by the installer. */
const noise = [
  /^(machine-id|machine-info|hostname|hostid|adjtime|localtime|mtab|killpower)$/,
  /^(locale|vconsole|resolv)\.conf$|^X11\/xorg\.conf\.d\/00-keyboard\.conf$/,
  /^\.rpm-ostree-.*\.stamp$|^issue\.d\/[^/]+\.issue$|^motd\.d\/boot-status$/,
  /^(\.updated|\.pwd\.lock|ld\.so\.cache|aliases\.db|udev\/hwdb\.bin)$/,
  // The last state before a change, and what only repeats the lists of users and groups.
  /^(passwd|group|shadow|gshadow|subuid|subgid)-$/,
  /^(shadow|gshadow|subuid|subgid)$/,
  /^ssh\/ssh_host_|^tmpfiles\.d\/bootc-root-ssh\.conf$/,
  /^zfs\/(zpool\.cache|zfs-list\.cache\/)/,
  /^(lvm|nvme|iscsi|selinux\/targeted|pki\/ca-trust\/extracted)\//,
  /^docker\/key\.json$/,
  // What a machine keeps from the Linux before SnakeDen.
  /^NetworkManager\/system-connections\/fixed\.nmconnection$/,
];
/** What the agent and the programs that it turns on write. Its other files say so themselves. */
const own = [
  /^systemd\/system\/(snakeden|nut)-/,
  /^systemd\/system\/[^/]+\.(wants|requires|upholds)\/(snakeden|nut|smb|nfs|incus)[-.@]/,
  /^ups\/snakeden\./,
];
const quiet = [...noise, ...own];

/** These never need a secret. Any other can hold one, so the den doesn't get to see it. */
const harmless = [
  /^(hosts|sysctl\.conf|chrony\.conf|ssh\/sshd_config|selinux\/config)$/,
  /^(sysctl|modprobe|modules-load|ssh\/sshd_config|security\/limits)\.d\/[^/]+\.conf$/,
  /^security\/limits\.conf$|^systemd\/(journald|logind|timesyncd|sleep)\.conf(\.d\/[^/]+\.conf)?$/,
  /^snakeden\/(firewall\.d\/[^/]+\.nft|zfs-memory)$|^containers\/policy\.json$/,
];
/** Should somebody have put one there anyway. */
const looksSecret =
  /(password|passwd|passphrase|secret|token|credential|private|api[_-]?key)\w*["']?\s*[=:]|:\/\/[^\s/]*:[^\s/]*@|AGE-SECRET-KEY-/i;

/** Where the installer puts the parts of the disk of the system. */
const ownMounts =
  /^(none|swap|\/|\/boot|\/boot\/efi|\/var|\/var\/lib\/snakeden|\/sysroot)$/;

/** People get a number from here on. */
const firstPerson = 1000;

/** What SnakeDen has made here, which leaves traces in files that belong to everybody. */
export type Known = {
  apps: string[];
  users: string[];
  groups: string[];
};

/** Users and groups from the settings that somebody has agreed to. */
export function knownAccounts(folder: string): Omit<Known, "apps"> {
  const toml = new Memory(folder).agreed();
  if (toml === undefined) return { users: [], groups: [] };
  const { users, groups } = readMachine(toml, () => {});
  const nameOf = ({ name }: { name: string }) => name;
  return { users: users.map(nameOf), groups: groups.map(nameOf) };
}

export type ChangedFilesOptions = {
  run: Run;
  /** For a moment, for texts that are compared. */
  temporary: string;
  /** Undefined for as long as nobody can tell, right after the start. */
  known(): Promise<Known | undefined>;
  /** Tests have their own. */
  root?: string;
  now?: () => number;
};

/** What somebody has changed in /etc by hand. Everything else of the system can't be changed. */
export class ChangedFiles {
  private readonly etc: string;
  private readonly before: string;
  private found: { files: ChangedFile[]; at: number } | undefined;

  constructor(private readonly options: ChangedFilesOptions) {
    const { root = "/" } = options;
    this.etc = join(root, "etc");
    // The image has its own version of /etc here.
    this.before = join(root, "usr/etc");
  }

  /** For the report. Undefined while it isn't known what SnakeDen itself has made. */
  async listSome(): Promise<Files | undefined> {
    const { now = () => performance.now() } = this.options;
    if (!this.found || now() - this.found.at >= freshMs) {
      if (!(await this.options.known())) return undefined;
      await this.list();
    }
    const { files } = this.found!;
    return {
      files: files.slice(0, mostFiles),
      ...(files.length > mostFiles && { isCut: true }),
    };
  }

  /** All of them, as they are now. */
  async list(): Promise<ChangedFile[]> {
    const { now = () => performance.now(), root = "/" } = this.options;
    const [differing, known] = await Promise.all([
      this.compare(),
      this.options.known(),
    ]);
    if (!known) {
      throw new AgentProblem(
        "SnakeDen has just started on this machine. Try again in a moment.",
      );
    }
    const files: ChangedFile[] = [];
    for (const { path, kind } of differing) {
      if (quiet.some((one) => one.test(path)) || path.length > 250) continue;
      const file: ChangedFile = {
        id: createHash("sha256").update(path).digest("hex").slice(0, 32),
        path: `/etc/${path}`,
        kind,
      };
      if (path === "passwd" || path === "group") {
        const note = this.accounts(path, known, root);
        if (note) files.push({ ...file, note });
        continue;
      }
      if (path === "fstab") {
        const note = this.mounts();
        if (note) files.push({ ...file, note });
        continue;
      }
      const app = /^snakeden\/firewall\.d\/(.+)\.nft$/.exec(path)?.[1];
      if (app && known.apps.includes(app)) continue;
      const now = kind === "removed" ? undefined : await this.read(path);
      if (now !== undefined && isOurs(now)) continue;
      const canShow = this.texts(path, kind) !== undefined;
      files.push({ ...file, ...(canShow && { canShow }) });
    }
    this.found = { files, at: now() };
    return files;
  }

  /** The difference, only for a file that can't hold a secret. */
  async show(id: string): Promise<string> {
    const file = (await this.list()).find((one) => one.id === id);
    if (!file) throw new AgentProblem("This file is as before again.");
    const texts = file.canShow
      ? this.texts(file.path.slice("/etc/".length), file.kind)
      : undefined;
    if (!texts) {
      throw new AgentProblem(
        "This file could hold a secret, so it's only shown on the machine itself.",
      );
    }
    const folder = mkdtempSync(join(this.options.temporary, "changes-"));
    try {
      writeFileSync(join(folder, "before"), texts.before);
      writeFileSync(join(folder, "now"), texts.now);
      const { out } = await this.options.run([
        ...["git", "diff", "--no-index", "--no-ext-diff", "--no-textconv"],
        ...["--no-color", "--", join(folder, "before"), join(folder, "now")],
      ]);
      const start = out.indexOf("\n@@");
      return start < 0 ? "" : out.slice(start + 1);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }

  private async compare() {
    const found: { path: string; kind: ChangedFile["kind"] }[] = [];
    const visit = async (folder: string) => {
      const [before, now] = await Promise.all([
        namesIn(join(this.before, folder)),
        namesIn(join(this.etc, folder)),
      ]);
      for (const name of [...new Set([...before, ...now])].toSorted()) {
        const path = folder ? `${folder}/${name}` : name;
        const [old, next] = await Promise.all([
          lookAt(join(this.before, path)),
          lookAt(join(this.etc, path)),
        ]);
        if (old?.isDirectory() || next?.isDirectory()) await visit(path);
        const [was, is] = [old, next].map((one) =>
          one && !one.isDirectory() ? one : undefined,
        );
        if (!was && !is) continue;
        if (!was) found.push({ path, kind: "added" });
        else if (!is) found.push({ path, kind: "removed" });
        else if (!(await this.isSame(path, was, is))) {
          found.push({ path, kind: "changed" });
        }
      }
    };
    await visit("");
    return found;
  }

  private async isSame(path: string, was: Stats, is: Stats): Promise<boolean> {
    const both = [join(this.before, path), join(this.etc, path)] as const;
    if (was.isSymbolicLink() && is.isSymbolicLink()) {
      return (await readlink(both[0])) === (await readlink(both[1]));
    }
    if (!was.isFile() || !is.isFile()) return false;
    if (was.mode !== is.mode || was.size !== is.size) return false;
    // An image has the same file twice on its disk, as long as nobody has changed it.
    if (was.dev === is.dev && was.ino === is.ino) return true;
    return (await readFile(both[0])).equals(await readFile(both[1]));
  }

  /** Undefined for what isn't a short text. */
  private async read(path: string): Promise<string | undefined> {
    const file = join(this.etc, path);
    const stats = await lookAt(file);
    if (!stats?.isFile() || stats.size > largestShown) return undefined;
    return await readFile(file, "utf8");
  }

  private texts(path: string, kind: ChangedFile["kind"]) {
    if (!harmless.some((one) => one.test(path))) return undefined;
    try {
      const before = kind === "added" ? "" : textOf(join(this.before, path));
      const now = kind === "removed" ? "" : textOf(join(this.etc, path));
      return [before, now].some((one) => looksSecret.test(one))
        ? undefined
        : { before, now };
    } catch {
      return undefined;
    }
  }

  /** Names the users or groups that are here for another reason than SnakeDen and the system. */
  private accounts(
    path: "passwd" | "group",
    known: Known,
    root: string,
  ): string | undefined {
    const [before, now] = [this.before, this.etc].map(
      (folder) =>
        new Map(
          (readOptional(join(folder, path)) ?? "")
            .split("\n")
            .filter(Boolean)
            .map((line) => {
              // The second field says something about the password.
              const [name = "", , ...rest] = line.split(":");
              return [name, rest] as const;
            }),
        ),
    ) as [Map<string, string[]>, Map<string, string[]>];
    const system = declaredIn(join(root, "usr/lib/sysusers.d"));
    const names = [...new Set([...before.keys(), ...now.keys()])];
    if (path === "group") {
      const found = names.flatMap((name) => {
        // Only the last field matters in a group of the system: who else belongs to it.
        const members = membersOf(now.get(name)).filter(
          (one) =>
            !membersOf(before.get(name)).includes(one) &&
            !known.users.includes(one) &&
            !system.members.has(`${one} ${name}`),
        );
        const isNew =
          !before.has(name) &&
          Number(now.get(name)?.[0]) >= firstPerson &&
          !known.groups.includes(name) &&
          !system.names.has(name);
        if (members.length > 0) return [`${name} (with ${members.join(", ")})`];
        return isNew ? [name] : [];
      });
      return found.length > 0
        ? shorten(`Groups: ${found.join(", ")}`, 300)
        : undefined;
    }
    const found = names.filter((name) => {
      const [was, is] = [before.get(name), now.get(name)];
      if (was?.join(":") === is?.join(":")) return false;
      if (known.users.includes(name) || system.names.has(name)) return false;
      // Programs of the system get theirs at the first start.
      return was !== undefined || Number(is?.[0]) >= firstPerson;
    });
    return found.length > 0
      ? shorten(`Users: ${found.join(", ")}`, 300)
      : undefined;
  }

  private mounts(): string | undefined {
    const text = readOptional(join(this.etc, "fstab")) ?? "";
    const places = text.split("\n").flatMap((line) => {
      const [, place] = /^\s*[^#\s]\S*\s+(\S+)/.exec(line) ?? [];
      return place && !ownMounts.test(place) ? [place] : [];
    });
    return places.length > 0
      ? shorten(`Mounts: ${places.join(", ")}`, 300)
      : undefined;
  }
}

function textOf(path: string): string {
  // A link could lead to a secret.
  if (!lstatSync(path).isFile()) throw new Error("This isn't a file.");
  const content = readFileSync(path);
  if (content.length > largestShown || content.includes(0)) {
    throw new Error("This isn't a short text.");
  }
  return content.toString("utf8");
}

const isGone = (error: unknown) =>
  ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

async function namesIn(folder: string): Promise<string[]> {
  try {
    return await readdir(folder);
  } catch (error) {
    if (isGone(error)) return [];
    throw error;
  }
}

async function lookAt(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (isGone(error)) return undefined;
    throw error;
  }
}

const membersOf = (group: string[] | undefined) =>
  (group?.at(-1) ?? "").split(",").filter(Boolean);

/** The users and groups that parts of the system make at the start, as sysusers.d(5) says. */
function declaredIn(folder: string) {
  const names = new Set<string>();
  /** Such as "nut dialout", for a user and one more group. */
  const members = new Set<string>();
  let files: string[] = [];
  try {
    files = readdirSync(folder);
  } catch {
    // This system has none.
  }
  for (const name of files) {
    for (const line of readFileSync(join(folder, name), "utf8").split("\n")) {
      const [kind = "", first = "", second = ""] = line.trim().split(/\s+/);
      if (/^[ug]!?$/.test(kind)) names.add(first);
      if (kind === "m") members.add(`${first} ${second}`);
    }
  }
  return { names, members };
}
