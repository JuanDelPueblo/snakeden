import type { Disk, Pool } from "../../core/types.ts";

/** The parts of a `pool.query` entry that matter here (middlewared/plugins/pool_/pool.py). */
export type PoolReply = {
  name: string;
  status: string;
  healthy: boolean;
  status_code: string | null;
  scan: {
    function: string | null;
    state: string | null;
    end_time: DateReply | null;
    percentage: number | null;
  } | null;
  topology: Record<string, Vdev[]> | null;
};

/** Dates arrive as milliseconds (truenas_api_client/ejson.py). */
export type DateReply = { $date: number };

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
  /** What TrueNAS remembers about a disk that doesn't work. */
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

/** Losing one of these loses the pool. The others hold copies or nothing yet. */
const critical = ["data", "special", "dedup"];

export function translatePool(
  pool: PoolReply,
  known: Map<string, DiskReply>,
  temperatures: Temperatures,
): Omit<Pool, "id" | "machineId" | "usage" | "contents"> {
  const disks = listDisks(pool, known, temperatures);
  const toleratesFailures = countSpareFailures(pool);
  const { scan } = pool;
  const checked =
    scan?.function === "SCRUB" && scan.state === "FINISHED"
      ? scan.end_time?.$date
      : undefined;
  return {
    name: pool.name,
    ...judge(pool, disks, toleratesFailures),
    toleratesFailures,
    disks: disks.map(({ status: _, errors: __, ...disk }) => disk),
    checkedAt: checked ? new Date(checked).toISOString() : undefined,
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
  // The disk that is being filled counts as failed. TrueNAS only tells which one it is when it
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

type FoundDisk = Disk & { status: string; errors: number };

function listDisks(
  pool: PoolReply,
  known: Map<string, DiskReply>,
  temperatures: Temperatures,
): FoundDisk[] {
  // A spare in use appears twice: in its own list and where it stands in.
  const leaves = new Map<string, Vdev>();
  const visit = (vdev: Vdev) => {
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
  toleratesFailures: number,
): Pick<Pool, "condition" | "problem"> {
  const bad = disks.filter((disk) => isBad(disk.status));
  const risk =
    bad.length > 0 && toleratesFailures === 0
      ? " One more failed disk could lose data."
      : "";

  switch (pool.status) {
    case "ONLINE":
    case "DEGRADED":
      break;
    case "SUSPENDED":
      return {
        condition: "failed",
        problem:
          "The pool has stopped because its disks don't answer. Check the disks and their cables, then restart the machine.",
      };
    case "OFFLINE":
    case "FAULTED":
    case "UNAVAIL":
    case "REMOVED":
      return {
        condition: "failed",
        problem: `The pool can't be opened. ${bad.length > 0 ? describe(bad) : "Check that all its disks are connected."}`,
      };
    default:
      return {
        condition: "unknown",
        problem: "The pool is in an unknown state. Look at the TrueNAS page.",
      };
  }

  if (isRebuilding(pool)) {
    const percent = Math.floor(pool.scan?.percentage ?? 0);
    return {
      condition: "degraded",
      problem: `The pool is copying data to a disk, ${percent}% done. Leave the machine running.${toleratesFailures === 0 ? " Until then, a failed disk could lose data." : ""}`,
    };
  }
  if (bad.length > 0) {
    return { condition: "degraded", problem: `${describe(bad)}${risk}` };
  }
  if (pool.status === "ONLINE" && pool.healthy) return { condition: "healthy" };
  if (pool.status_code === "CORRUPT_DATA") {
    return {
      condition: "degraded",
      problem:
        "Some files are damaged. Find them on the TrueNAS page and restore them from a backup.",
    };
  }
  const suspects = disks.filter((disk) => disk.errors > 0);
  if (suspects.length > 0) {
    const names = suspects.map(nameOf).join(" and ");
    return {
      condition: "degraded",
      problem: `${names} had read or write errors. Check the cable, and replace the disk if they come back.`,
    };
  }
  return {
    condition: "degraded",
    problem: "Something is wrong with this pool. Look at the TrueNAS page.",
  };
}

function describe(bad: FoundDisk[]): string {
  const [first] = bad;
  if (!first) return "";
  if (bad.length > 1) {
    return `${bad.length} disks don't work: ${bad.map(nameOf).join(", ")}. Replace them.`;
  }
  const subject = first.name.startsWith("Missing disk")
    ? "A disk"
    : nameOf(first);
  switch (first.status) {
    case "OFFLINE":
      return `${subject} is switched off. Switch it on again on the TrueNAS page, or replace it.`;
    case "REMOVED":
    case "UNAVAIL":
      return `${subject} is missing. Check its cable, or replace it.`;
    default:
      return `${subject} has failed. Replace it.`;
  }
}

function nameOf(disk: Disk): string {
  return disk.model ? `Disk ${disk.name} (${disk.model})` : `Disk ${disk.name}`;
}
