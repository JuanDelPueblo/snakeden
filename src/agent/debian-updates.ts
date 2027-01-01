import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { updateHistory } from "./debian-history.ts";
import { foreignUpdater } from "./foreign-updater.ts";
import {
  keptSystems,
  type NextKernel,
  nextKernel,
  startOlder,
  systemProgram,
} from "./machine/debian-keeper.ts";
import { systemPaths } from "./machine/files.ts";
import type { DebianChanger } from "./machine/debian-types.ts";
import type { UpdatesReport } from "./protocol.ts";
import type { Run } from "./run.ts";
import { AgentProblem, type SystemUpdater } from "./system.ts";

type DebianUpdates = NonNullable<UpdatesReport["debian"]>;
type Waiting = DebianUpdates["waiting"][number];

/** What travels to the den at most. The rest is only counted. */
const mostWaiting = 300;
const hour = 60 * 60_000;
const day = 24 * hour;
/** The security updates of Debian get a new list several times a day, so an older one wasn't renewed. */
const oldMs = 3 * day;
/** A look at all packages takes a second of a processor, and a report goes out each minute. */
const longestMs = hour;

/**
 * Asks apt what it would do, which changes nothing. Without the two files, apt would write what it has read
 * into its cache.
 */
const simulate = [
  ...["apt-get", "--simulate", "--with-new-pkgs"],
  ...["-o", "Dir::Cache::pkgcache=", "-o", "Dir::Cache::srcpkgcache="],
  "upgrade",
];

/** For a machine with its own Debian: which updates wait there, by what Debian itself has fetched last. */
export function debianUpdater({
  run,
  changer,
  root = "/",
  now = Date.now,
}: {
  run: Run;
  /** Installs them. Without one, they are only shown. */
  changer?: Pick<DebianChanger, "installUpdates">;
  root?: string;
  now?: () => number;
}): SystemUpdater {
  const readHistory = updateHistory(root, now);
  const paths = { helpers: join(root, systemPaths.helpers) };
  /** Only a machine with ZFS or with older systems has the script that knows more about kernels. */
  const isKept = () => existsSync(systemProgram(paths));
  const readKernel = async () =>
    isKept() ? await nextKernel(run, paths) : undefined;
  let latest: { of: string; at: number; found: UpdatesReport } | undefined;

  async function look(): Promise<UpdatesReport> {
    const fetchedAt = lastFetch(root);
    if (fetchedAt === undefined) {
      return {
        problem:
          "Debian hasn't fetched its list of packages yet. Run apt update on the machine.",
      };
    }
    const checkedAt = new Date(fetchedAt).toISOString();
    const { waiting, held } = await readWaiting(run);
    const isOld = now() - fetchedAt > oldMs;
    return {
      checkedAt,
      ...(isOld && {
        problem:
          "Debian hasn't fetched a new list of packages for days, so newer updates can be missing. Run apt update on the machine.",
      }),
      debian: {
        id: idOf(waiting),
        waiting: waiting
          // What closes a hole must not be what is cut off.
          .toSorted((a, b) => Number(!!b.isSecurity) - Number(!!a.isSecurity))
          .slice(0, mostWaiting),
        count: waiting.length,
        ...(held.length > 0 && { held: held.slice(0, 100) }),
        ...(changer && { canInstall: true }),
      },
    };
  }

  async function findWaiting(refresh: boolean): Promise<UpdatesReport> {
    const of = stateOf(root);
    const age = latest ? Math.abs(now() - latest.at) : Infinity;
    if (latest && !refresh && latest.of === of && age < longestMs) {
      return latest.found;
    }
    try {
      const found = await look();
      latest = { of, at: now(), found };
      return found;
    } catch (error) {
      latest = undefined;
      if (error instanceof AgentProblem) return { problem: error.message };
      console.error("Couldn't ask apt for updates:", error);
      return {
        problem: "Couldn't ask apt for updates. Try again in a few minutes.",
      };
    }
  }

  const system = foreignUpdater(root);
  return {
    ...system,
    async restartNeededSince() {
      const since = await system.restartNeededSince();
      const kernel = await readKernel();
      // The machine would start the same kernel again.
      if (kernel?.lacks) return isOnlyKernel(root) ? undefined : since;
      return since ?? newKernelSince(root);
    },
    async previous() {
      if (!isKept()) return undefined;
      const [newest] = await keptSystems(run, paths);
      return newest && { id: newest.id, name: `Debian of ${newest.at}` };
    },
    async goBack(seen, step) {
      step("Going back to the system before");
      await startOlder(seen, run, paths);
    },
    /** Debian fetches the list itself. With `refresh`, only what it has now is read again. */
    async findUpdates(refresh) {
      const [found, kernel] = await Promise.all([
        findWaiting(refresh),
        readKernel(),
      ]);
      const history = readHistory();
      return {
        ...found,
        ...(kernel?.lacks && { problem: describeKernel(kernel) }),
        ...(history.length > 0 && { history }),
      };
    },
    async install(seen, step) {
      if (!changer) {
        throw new AgentProblem(
          "SnakeDen only shows the updates of this machine. Install them in Debian.",
        );
      }
      step("Looking for updates");
      const { waiting } = await readWaiting(run);
      if (idOf(waiting) !== seen) {
        throw new AgentProblem(
          "Debian has other updates by now. Look at them and try again.",
        );
      }
      await changer.installUpdates(step);
    },
  };
}

const describeKernel = ({ version, lacks, instead }: NextKernel) => {
  const what =
    lacks === "zfs"
      ? `ZFS couldn't be built for the new kernel ${version}.`
      : `The new kernel ${version} isn't complete.`;
  return instead
    ? `${what} The machine starts ${instead} until that works.`
    : `${what} Don't restart the machine, because no other kernel is there.`;
};

/** Whether only new kernels want a restart. Each package that wants one is in this list. */
function isOnlyKernel(root: string): boolean {
  try {
    const list = readFileSync(join(root, "run/reboot-required.pkgs"), "utf8");
    return list
      .split("\n")
      .every((name) => name === "" || name.startsWith("linux-"));
  } catch {
    // Going back to an older system wants one too, and writes no list.
    return false;
  }
}

async function readWaiting(
  run: Run,
): Promise<{ waiting: Waiting[]; held: string[] }> {
  const { code, out, error } = await run(simulate);
  if (code === 0) return { waiting: waitingIn(out), held: heldIn(out) };
  if (/could not get lock|unable to (acquire|lock)/i.test(error)) {
    throw new AgentProblem(
      "Another program is installing packages now. Look again when it's done.",
    );
  }
  if (error.includes("dpkg --configure -a")) {
    throw new AgentProblem(
      'An installation of packages was interrupted. Run "dpkg --configure -a" on the machine.',
    );
  }
  const reason = error
    .split("\n")
    .find((line) => line.startsWith("E: "))
    ?.slice(3, 300);
  throw new AgentProblem(
    reason
      ? `Couldn't ask apt for updates: ${reason}`
      : "Couldn't ask apt for updates.",
  );
}

/**
 * Such as "Inst bash [5.2.37-2] (5.2.37-3 Debian:13.8/stable, Debian-Security:13/stable-security [amd64])".
 * Without the first version, a package is new, because an update needs it.
 */
const waitingIn = (out: string): Waiting[] =>
  out.split("\n").flatMap((line) => {
    const [, name, from, to, sources = ""] =
      /^Inst (\S+) \[([^\]]+)\] \((\S+) ?([^)]*)\)/.exec(line) ?? [];
    if (!name || !from || !to) return [];
    const isSecurity = sources
      .split(", ")
      .some((one) => /^Debian-Security:|-security\b/i.test(one));
    return [
      {
        ...{ name: name.slice(0, 100), from: from.slice(0, 100) },
        to: to.slice(0, 100),
        ...(isSecurity && { isSecurity }),
      },
    ];
  });

/** Those that apt leaves as they are, because somebody has said so or because another one would go. */
function heldIn(out: string): string[] {
  const lines = out.split("\n");
  const start = lines.findIndex((line) => /have been kept back:$/.test(line));
  if (start < 0) return [];
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => !line.startsWith("  "));
  return rest
    .slice(0, end < 0 ? undefined : end)
    .flatMap((line) => line.trim().split(/\s+/))
    .map((name) => name.slice(0, 100));
}

const idOf = (waiting: Waiting[]) =>
  createHash("sha256")
    .update(
      waiting
        .map(({ name, to }) => `${name} ${to}`)
        .sort()
        .join(),
    )
    .digest("hex");

const modifiedAt = (path: string) =>
  statSync(path, { throwIfNoEntry: false })?.mtimeMs;

/** When apt last got a list that was new. A look that failed doesn't change this folder. */
function lastFetch(root: string): number | undefined {
  const lists = join(root, "var/lib/apt/lists");
  let names: string[] = [];
  try {
    names = readdirSync(lists);
  } catch {
    // It isn't there on a new machine.
  }
  if (!names.some((name) => /_(In)?Release$/.test(name))) return undefined;
  return Math.max(
    modifiedAt(lists) ?? 0,
    modifiedAt(join(root, "var/lib/apt/periodic/update-success-stamp")) ?? 0,
  );
}

/**
 * Since when a newer kernel waits for a restart. Debian only says so with the package unattended-upgrades.
 * A newer one that was there at the start already doesn't count, because somebody chose the older one then.
 */
function newKernelSince(root: string): string | undefined {
  try {
    const read = (path: string) => readFileSync(join(root, path), "utf8");
    const running = read("proc/sys/kernel/osrelease").trim();
    const startedMs =
      Number(/^btime (\d+)$/m.exec(read("proc/stat"))![1]) * 1000;
    const since = readdirSync(join(root, "boot"))
      .filter((name) => name.startsWith("vmlinuz-"))
      .filter((name) => compareVersions(name.slice(8), running) > 0)
      // Its other time is that of the package.
      .map((name) => statSync(join(root, "boot", name)).ctimeMs)
      .filter((at) => at > startedMs);
    if (since.length > 0) return new Date(Math.min(...since)).toISOString();
  } catch {
    // Without a kernel of its own, nothing waits either.
  }
  return undefined;
}

const { compare: compareVersions } = new Intl.Collator("en", { numeric: true });

/** Changes with every installation, with every new list and with the settings of apt. */
const stateOf = (root: string) =>
  [
    ...["var/lib/dpkg/status", "var/lib/dpkg/updates", "var/lib/apt/lists"],
    ...["var/lib/apt/extended_states", "etc/apt/sources.list"],
    ...["etc/apt/sources.list.d", "etc/apt/preferences.d"],
  ]
    .map((path) => modifiedAt(join(root, path)))
    .join();
