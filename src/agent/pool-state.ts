import { lowerFirst } from "../core/change-words.ts";
import type { PoolReport } from "./protocol.ts";

/** What `zfs.ts` makes from the answer of `zpool status`. */
export type PoolLayout = {
  name: string;
  status: string;
  /** ZFS has nothing to complain about. */
  healthy: boolean;
  hasDamagedFiles: boolean;
  /** The newest check or rebuild. Null when there was none. */
  scan: {
    /** "SCRUB" for a check, "RESILVER" for a rebuild */
    function: string;
    state: string;
    /** In milliseconds. */
    endedAt?: number;
    percentage: number;
  } | null;
  /** The groups of disks by what they hold, such as "data" or "cache". */
  groups: Record<string, Vdev[]>;
};

/** One node of a pool's layout. */
export type Vdev = {
  guid: string;
  type: string;
  status: string;
  sizeBytes?: number;
  /** While reading, writing and checking what was read. */
  errors?: number;
  /** Only for dRAID. */
  parity?: number;
  /** The current name of the disk, for example "sda". Missing when the disk is gone. */
  disk?: string;
  children: Vdev[];
};

type Disk = PoolReport["disks"][number];
/** What is known about each disk, by its name. */
export type KnownDisks = Map<
  string,
  Pick<Disk, "model" | "sizeBytes" | "kind" | "temperatureC">
>;

const look = 'Run "zpool status" on the machine to see more.';

/** Losing one of these loses the pool. The others hold copies or nothing yet. */
const critical = ["data", "special", "dedup"];

/** Without `checkedAt` when nobody can tell. */
export function describePool(
  pool: PoolLayout,
  known: KnownDisks,
): Omit<PoolReport, "usage" | "contents"> {
  const disks = listDisks(pool, known);
  const toleratesFailures = countSpareFailures(pool);
  const { scan } = pool;
  const checked =
    scan?.function === "SCRUB" && scan.state === "FINISHED"
      ? scan.endedAt
      : undefined;
  return {
    name: pool.name,
    ...judge(pool, disks),
    toleratesFailures,
    disks: disks.map(
      ({ status: _, errors: __, isReplaced: ___, ...disk }) => disk,
    ),
    checkedAt: checked
      ? new Date(checked).toISOString()
      : // ZFS only knows the newest one. A pool that had neither was never checked.
        scan === null
        ? null
        : undefined,
  };
}

function isRebuilding(pool: PoolLayout): boolean {
  return pool.scan?.function === "RESILVER" && pool.scan.state === "SCANNING";
}

/** How many more disks may fail, whichever they are. */
function countSpareFailures(pool: PoolLayout): number {
  if (pool.status !== "ONLINE" && pool.status !== "DEGRADED") return 0;
  const groups = critical.flatMap((name) => pool.groups[name] ?? []);
  if (groups.length === 0) return 0;

  const rebuilding = isRebuilding(pool);
  // The disk that is being filled counts as failed. ZFS only tells which one it is when it
  // replaces another disk, so in any other case every group loses one.
  const unknownRebuild =
    rebuilding && !groups.some((group) => group.children.some(isReplacement));
  const spare = Math.min(
    ...groups.map((group) => {
      const failed = group.children.filter(
        (child) => !works(child, rebuilding),
      ).length;
      return redundancy(group) - failed;
    }),
  );
  return Math.max(0, unknownRebuild ? spare - 1 : spare);
}

function redundancy(group: Vdev): number {
  if (group.type === "MIRROR") return group.children.length - 1;
  if (group.type.startsWith("RAIDZ")) return Number(group.type.slice(5)) || 1;
  if (group.type.startsWith("DRAID")) return group.parity ?? 1;
  return 0;
}

/** A failed disk together with its replacement. */
function isReplacement(vdev: Vdev): boolean {
  return vdev.type === "REPLACING" || vdev.type === "SPARE";
}

function works(vdev: Vdev, rebuilding: boolean): boolean {
  if (!isReplacement(vdev)) return vdev.status === "ONLINE";
  // The first child is the original disk. The others are complete only after the rebuild.
  const complete = rebuilding ? vdev.children.slice(0, 1) : vdev.children;
  return complete.some((child) => child.status === "ONLINE");
}

type FoundDisk = Disk & {
  status: string;
  errors: number;
  /** Another disk is taking its place. */
  isReplaced: boolean;
};

function listDisks(pool: PoolLayout, known: KnownDisks): FoundDisk[] {
  // A spare in use appears twice: in its own list and where it stands in.
  const leaves = new Map<string, Vdev>();
  const replaced = new Set<string>();
  const visit = (vdev: Vdev) => {
    // The first child is the original disk.
    if (isReplacement(vdev)) replaced.add(vdev.children[0]?.guid ?? "");
    if (vdev.children.length > 0) vdev.children.forEach(visit);
    else if (!leaves.has(vdev.guid)) leaves.set(vdev.guid, vdev);
  };
  for (const group of Object.values(pool.groups)) group.forEach(visit);

  const taken = new Set<string>();
  return [...leaves.values()].map((leaf) => {
    const info = leaf.disk ? known.get(leaf.disk) : undefined;
    // Linux may have given the name of a missing disk to another one.
    let name = leaf.disk ?? "";
    if (name === "" || taken.has(name)) name = "Missing disk";
    for (let i = 2; taken.has(name); i++) name = `Missing disk ${i}`;
    taken.add(name);

    const { errors = 0 } = leaf;
    return {
      name,
      model: info?.model,
      sizeBytes: info?.sizeBytes ?? leaf.sizeBytes ?? 0,
      kind: info?.kind ?? "unknown",
      condition: isBad(leaf.status)
        ? "failed"
        : isSuspect(leaf)
          ? "unknown"
          : "healthy",
      temperatureC: info?.temperatureC,
      status: leaf.status,
      errors,
      isReplaced: replaced.has(leaf.guid),
    };
  });
}

/** ZFS doesn't use it anymore. Spares report other states, such as "AVAIL", when all is well. */
function isBad(status: string): boolean {
  return ["FAULTED", "OFFLINE", "REMOVED", "UNAVAIL"].includes(status);
}

/** ZFS goes on using a disk that is "DEGRADED", because it has read too much that was wrong. */
const isSuspect = ({
  status,
  errors = 0,
}: {
  status: string;
  errors?: number;
}) => status === "DEGRADED" || errors > 0;

function judge(
  pool: PoolLayout,
  disks: FoundDisk[],
): Pick<PoolReport, "condition" | "problem" | "advice"> {
  const { name } = pool;
  const bad = disks.filter((disk) => isBad(disk.status));

  switch (pool.status) {
    case "ONLINE":
    case "DEGRADED":
      break;
    case "SUSPENDED":
      return {
        condition: "failed",
        problem: `Pool ${name} has stopped because its disks don't answer`,
        advice: "Check the disks and their cables, then restart the machine.",
      };
    case "OFFLINE":
    case "FAULTED":
    case "UNAVAIL":
    case "REMOVED":
      return {
        condition: "failed",
        problem: `Pool ${name} can't be opened`,
        advice:
          bad.length > 0
            ? `Check ${joinNames(bad)}.`
            : "Check that all its disks are connected.",
      };
    default:
      return {
        condition: "unknown",
        problem: `Pool ${name} is in an unknown state`,
        advice: look,
      };
  }

  if (isRebuilding(pool)) {
    const percent = Math.floor(pool.scan!.percentage);
    const others = bad.filter((disk) => !disk.isReplaced);
    if (others.length > 0) {
      const { problem, advice: what } = describe(others, name);
      return {
        condition: "degraded",
        problem,
        advice: `Leave the machine running until the new disk is ready (${percent}% done). Then ${lowerFirst(what)}`,
      };
    }
    return {
      condition: "degraded",
      problem: `Pool ${name} is copying data to a new disk, ${percent}% done`,
      advice: "Leave the machine running.",
    };
  }
  if (bad.length > 0) return { condition: "degraded", ...describe(bad, name) };
  if (pool.status === "ONLINE" && pool.healthy) return { condition: "healthy" };
  if (pool.hasDamagedFiles) {
    return {
      condition: "degraded",
      problem: `Some files in pool ${name} are damaged`,
      advice:
        'Run "zpool status -v" on the machine to find them, and restore them from a backup.',
    };
  }
  const suspects = disks.filter(isSuspect);
  if (suspects.length > 0) {
    return {
      condition: "degraded",
      problem:
        suspects.length === 1
          ? `Disk ${suspects[0]!.name} in pool ${name} had read or write errors`
          : `${suspects.length} disks in pool ${name} had read or write errors`,
      advice:
        suspects.length === 1
          ? `Check the cable of ${joinNames(suspects)}. Replace the disk if the errors come back.`
          : `Check the cables of ${joinNames(suspects)}. Replace a disk if its errors come back.`,
    };
  }
  return {
    condition: "degraded",
    problem: `Pool ${name} has a problem`,
    advice: look,
  };
}

function describe(
  bad: FoundDisk[],
  pool: string,
): { problem: string; advice: string } {
  const first = bad[0]!;
  if (bad.length > 1) {
    return {
      problem: `${bad.length} disks in pool ${pool} don't work`,
      advice: `Replace ${joinNames(bad)}.`,
    };
  }
  const subject = first.name.startsWith("Missing disk")
    ? `A disk in pool ${pool}`
    : `Disk ${first.name} in pool ${pool}`;
  switch (first.status) {
    case "OFFLINE":
      return {
        problem: `${subject} is turned off`,
        advice:
          'Turn it on again with "zpool online" on the machine, or replace it.',
      };
    case "REMOVED":
    case "UNAVAIL":
      return {
        problem: `${subject} is missing`,
        advice: "Check its cable, or replace it.",
      };
    default:
      return { problem: `${subject} has failed`, advice: "Replace the disk." };
  }
}

/** For example "sda and sdb". */
function joinNames(disks: FoundDisk[]): string {
  return new Intl.ListFormat("en-GB", { type: "conjunction" }).format(
    disks.map(({ name }) =>
      name.startsWith("Missing disk") ? lowerFirst(name) : name,
    ),
  );
}
