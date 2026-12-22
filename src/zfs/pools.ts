import { lowerFirst } from "../core/change-words.ts";
import type { Disk, Pool } from "../core/types.ts";

/**
 * A pool as TrueNAS describes it: the parts of a `pool.query` entry that matter here
 * (middlewared/plugins/pool_/pool.py). `src/helper/zfs.ts` makes the same from `zpool status`.
 */
export type PoolReply = {
  name: string;
  status: string;
  healthy: boolean;
  status_code: string | null;
  scan: {
    function: string | null;
    state: string | null;
    /** In milliseconds. */
    end_time: { $date: number } | null;
    percentage: number | null;
  } | null;
  topology: Record<string, Vdev[]> | null;
};

/** One node of a pool's layout (ZFSVdev in py-libzfs, extended by plugins/pool_/topology.py). */
export type Vdev = {
  guid: string;
  type: string;
  status: string;
  stats?: {
    size?: number;
    read_errors?: number;
    write_errors?: number;
    checksum_errors?: number;
    draid_parity?: number;
  };
  /** The current name of the disk, for example "sda". Null when the disk is gone. */
  disk?: string | null;
  /** What is still known about a disk that doesn't work. */
  unavail_disk?: DiskReply | null;
  children: Vdev[];
};

/** The parts of a `disk.query` entry that matter here (middlewared/plugins/disk.py). */
export type DiskReply = {
  name: string;
  model: string | null;
  size: number | null;
  type: string | null;
};

export type Temperatures = Record<string, number | null>;

/** What to do where only the system itself can help. */
export type PoolAdvice = {
  look: string;
  damagedFiles: string;
  turnedOff: string;
};

/** Losing one of these loses the pool. The others hold copies or nothing yet. */
const critical = ["data", "special", "dedup"];

export function translatePool(
  pool: PoolReply,
  known: Map<string, DiskReply>,
  temperatures: Temperatures,
  advice: PoolAdvice,
): Omit<Pool, "id" | "machineId" | "usage" | "contents"> {
  const disks = listDisks(pool, known, temperatures);
  const toleratesFailures = countSpareFailures(pool);
  const { scan } = pool;
  const checked =
    scan?.function === "SCRUB" && scan.state === "FINISHED"
      ? scan.end_time?.$date
      : undefined;
  // TrueNAS only knows the newest check or rebuild. A pool that had neither was never checked.
  const neverChecked = scan !== null && scan.function === null;
  return {
    name: pool.name,
    ...judge(pool, disks, advice),
    toleratesFailures,
    disks: disks.map(
      ({ status: _, errors: __, isReplaced: ___, ...disk }) => disk,
    ),
    checkedAt: checked
      ? new Date(checked).toISOString()
      : neverChecked
        ? null
        : undefined,
  };
}

function isRebuilding(pool: PoolReply): boolean {
  return pool.scan?.function === "RESILVER" && pool.scan.state === "SCANNING";
}

/** How many more disks may fail, whichever they are. */
function countSpareFailures(pool: PoolReply): number {
  if (pool.status !== "ONLINE" && pool.status !== "DEGRADED") return 0;
  const groups = critical.flatMap((name) => pool.topology?.[name] ?? []);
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
  if (group.type.startsWith("DRAID")) return group.stats?.draid_parity ?? 1;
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

function listDisks(
  pool: PoolReply,
  known: Map<string, DiskReply>,
  temperatures: Temperatures,
): FoundDisk[] {
  // A spare in use appears twice: in its own list and where it stands in.
  const leaves = new Map<string, Vdev>();
  const replaced = new Set<string>();
  const visit = (vdev: Vdev) => {
    // The first child is the original disk.
    if (isReplacement(vdev)) replaced.add(vdev.children[0]?.guid ?? "");
    if (vdev.children.length > 0) vdev.children.forEach(visit);
    else if (!leaves.has(vdev.guid)) leaves.set(vdev.guid, vdev);
  };
  for (const group of Object.values(pool.topology ?? {})) group.forEach(visit);

  const taken = new Set<string>();
  return [...leaves.values()].map((leaf) => {
    const info = (leaf.disk && known.get(leaf.disk)) || leaf.unavail_disk;
    // Linux may have given the name of a missing disk to another one.
    let name = leaf.disk ?? info?.name ?? "";
    if (name === "" || taken.has(name)) name = "Missing disk";
    for (let i = 2; taken.has(name); i++) name = `Missing disk ${i}`;
    taken.add(name);

    const { stats } = leaf;
    const errors =
      (stats?.read_errors ?? 0) +
      (stats?.write_errors ?? 0) +
      (stats?.checksum_errors ?? 0);
    const temperature = leaf.disk ? temperatures[leaf.disk] : null;
    return {
      name,
      model: info?.model ?? undefined,
      sizeBytes: info?.size ?? stats?.size ?? 0,
      kind:
        info?.type === "HDD" ? "hdd" : info?.type === "SSD" ? "ssd" : "unknown",
      condition: isBad(leaf.status)
        ? "failed"
        : errors > 0
          ? "unknown"
          : "healthy",
      temperatureC: temperature == null ? undefined : Math.round(temperature),
      status: leaf.status,
      errors,
      isReplaced: replaced.has(leaf.guid),
    };
  });
}

/** Spares report other states, such as "AVAIL", when all is well. */
function isBad(status: string): boolean {
  return ["DEGRADED", "FAULTED", "OFFLINE", "REMOVED", "UNAVAIL"].includes(
    status,
  );
}

function judge(
  pool: PoolReply,
  disks: FoundDisk[],
  advice: PoolAdvice,
): Pick<Pool, "condition" | "problem" | "advice"> {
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
        advice: advice.look,
      };
  }

  if (isRebuilding(pool)) {
    const percent = Math.floor(pool.scan?.percentage ?? 0);
    const others = bad.filter((disk) => !disk.isReplaced);
    if (others.length > 0) {
      const { problem, advice: what } = describe(others, name, advice);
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
  if (bad.length > 0)
    return { condition: "degraded", ...describe(bad, name, advice) };
  if (pool.status === "ONLINE" && pool.healthy) return { condition: "healthy" };
  if (pool.status_code === "CORRUPT_DATA") {
    return {
      condition: "degraded",
      problem: `Some files in pool ${name} are damaged`,
      advice: advice.damagedFiles,
    };
  }
  const suspects = disks.filter((disk) => disk.errors > 0);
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
    advice: advice.look,
  };
}

function describe(
  bad: FoundDisk[],
  pool: string,
  advice: PoolAdvice,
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
        advice: advice.turnedOff,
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
