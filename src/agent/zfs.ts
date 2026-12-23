import { realpath } from "node:fs/promises";
import {
  type Dataset,
  datasetProperties,
  poolContents,
  poolUsage,
} from "../zfs/contents.ts";
import {
  type DiskReply,
  type PoolAdvice,
  type PoolReply,
  translatePool,
  type Vdev,
} from "../zfs/pools.ts";
import { type Block, isMissing } from "./disks.ts";
import type { DiskReport, PoolReport } from "./protocol.ts";
import type { Run } from "./run.ts";

/** A node in the layout of `zpool status --json` (cmd/zpool/zpool_main.c in OpenZFS 2.3). */
type ZfsNode = {
  name?: string;
  /** Missing for dRAID. */
  vdev_type?: string;
  /** Too long for a number here, but still good enough to tell two apart. */
  guid?: number;
  path?: string;
  state?: string;
  phys_space?: number;
  rep_dev_size?: number;
  read_errors?: number;
  write_errors?: number;
  checksum_errors?: number;
  vdevs?: Record<string, ZfsNode>;
};
type ZfsPool = {
  name: string;
  state: string;
  /** Why it isn't quite right, in several lines of English. */
  status?: string;
  msgid?: string;
  error_count?: number;
  scan_stats?: {
    function?: string;
    state?: string;
    end_time?: number;
    to_examine?: number;
    skipped?: number;
    issued?: number;
    /** A mirror or dRAID can also be rebuilt without a scan. */
    rebuild_stats?: Record<
      string,
      { state?: string; issued?: number; to_scan?: number }
    >;
  };
} & Partial<
  Record<
    "vdevs" | "special" | "dedup" | "logs" | "l2cache" | "spares",
    Record<string, ZfsNode>
  >
>;
type ZfsDataset = {
  type?: string;
  properties?: Record<string, { value?: unknown }>;
};

export const statusCommand = ["zpool", "status", "--json", "--json-int"];
export const datasetsCommand = (pool: string) => [
  "zfs",
  "list",
  "--json",
  "--json-int",
  "-r",
  "-t",
  "filesystem,volume",
  "-o",
  ["name", "type", ...datasetProperties].join(","),
  pool,
];

const advice: PoolAdvice = {
  look: 'Run "zpool status" on the machine to see more.',
  damagedFiles:
    'Run "zpool status -v" on the machine to find them, and restore them from a backup.',
  turnedOff:
    'Turn it on again with "zpool online" on the machine, or replace it.',
};

/**
 * What ZFS says about a pool in which nothing is wrong: it could have newer features, has another block
 * size than its disks, or checks itself after a rebuild. These have no `msgid` to tell them by.
 */
const harmless =
  /not enabled on the pool|legacy on-disk format|non-native block size|compatibility|being resilvered|been sequentially resilvered/;

/** Docker keeps each layer of an image in a dataset of its own when its folder is on ZFS. */
const dockerLayer = /\/[0-9a-f]{64}(-init)?$/;

export type PoolsOptions = {
  run: Run;
  /** Follows links such as those in /dev/disk/by-id. */
  resolve?: (path: string) => Promise<string>;
};

/** Reads the pools of ZFS 2.3 and newer. Older versions don't speak JSON, and their pools are left out. */
export function createPools({ run, resolve = realpath }: PoolsOptions) {
  let last: PoolReport[] = [];

  async function readDatasets(pool: string): Promise<Dataset | undefined> {
    const { out } = await run(datasetsCommand(pool), { timeoutMs: 20_000 });
    return out ? datasetTree(JSON.parse(out), pool) : undefined;
  }

  async function readPool(
    pool: ZfsPool,
    blocks: Block[],
    disks: DiskReport[],
  ): Promise<PoolReport> {
    const { reply, known } = await toReply(pool, blocks, disks, resolve);
    const temperatures = Object.fromEntries(
      blocks.flatMap(({ id, name, parts }) => {
        const found = disks.find((disk) => disk.id === id)?.temperatureC;
        return [name, ...parts].map((one) => [one, found ?? null]);
      }),
    );
    const before = last.find(({ name }) => name === pool.name);
    // A pool that doesn't answer has no list of its contents.
    const root = await readDatasets(pool.name).catch((error: unknown) => {
      console.error(`Couldn't read what is in the pool ${pool.name}:`, error);
      return undefined;
    });
    const translated = translatePool(reply, known, temperatures, advice);
    return {
      ...translated,
      // ZFS only knows the newest check or rebuild, and while one runs, not the one before.
      checkedAt:
        translated.checkedAt === undefined
          ? before?.checkedAt
          : translated.checkedAt,
      usage: root
        ? poolUsage(root)
        : (before?.usage ?? { usedBytes: 0, totalBytes: 0 }),
      contents: root
        ? poolContents(root, "", { vmDisks: new Map(), copies: new Map() }).map(
            ({ label, bytes }) => ({ label, bytes }),
          )
        : (before?.contents ?? []),
    };
  }

  return {
    async read(blocks: Block[], disks: DiskReport[]): Promise<PoolReport[]> {
      let pools: ZfsPool[];
      try {
        const { out, error } = await run(statusCommand, { timeoutMs: 20_000 });
        if (!out) {
          // Its module isn't loaded, or it's too old.
          if (last.length === 0) return [];
          throw new Error(error || "zpool said nothing.");
        }
        const reply = JSON.parse(out) as { pools?: Record<string, ZfsPool> };
        pools = Object.values(reply.pools ?? {});
      } catch (error) {
        if (isMissing(error)) return (last = []);
        console.error("Couldn't read the pools:", error);
        return last.map((pool) => ({
          ...pool,
          condition: "unknown",
          problem: `Pool ${pool.name} doesn't answer`,
          advice: "Check the disks and their cables.",
        }));
      }
      const found = await Promise.all(
        pools.map((pool) =>
          readPool(pool, blocks, disks).catch((error: unknown) => {
            console.error("Couldn't understand a pool:", error);
            return [];
          }),
        ),
      );
      return (last = found.flat());
    },
  };
}

export type Pools = ReturnType<typeof createPools>;

/** Says it the way TrueNAS does, so that the same rules decide about both. */
async function toReply(
  pool: ZfsPool,
  blocks: Block[],
  disks: DiskReport[],
  resolve: (path: string) => Promise<string>,
): Promise<{ reply: PoolReply; known: Map<string, DiskReply> }> {
  const known = new Map<string, DiskReply>();
  const diskOf = new Map<string, string>();
  for (const block of blocks) {
    const disk = disks.find(({ id }) => id === block.id);
    const kind = disk?.kind ?? block.kind;
    for (const name of [block.name, ...block.parts]) {
      diskOf.set(name, block.name);
      known.set(name, {
        name,
        model: disk?.model ?? block.model ?? null,
        size: block.sizeBytes,
        type: kind === "unknown" ? null : kind.toUpperCase(),
      });
    }
  }

  const named = new Map<string, string>();
  /** The name of the disk, or that of the partition for a disk that is in the pool more than once. */
  async function nameOf(node: ZfsNode, guid: string, status: string) {
    const { path } = node;
    if (!path) return null;
    const gone = status === "UNAVAIL" || status === "REMOVED";
    // The name may belong to another disk now. The links in /dev/disk always mean the same one.
    if (gone && /^\/dev\/[^/]+$/.test(path)) return null;
    const real = await resolve(path).catch(() => undefined);
    const part = real?.slice(real.lastIndexOf("/") + 1);
    const disk = part && diskOf.get(part);
    // A pool can also be made of files.
    if (!disk) return gone ? null : path.slice(path.lastIndexOf("/") + 1);
    for (const name of [disk, part]) {
      if ((named.get(name) ?? guid) !== guid) continue;
      named.set(name, guid);
      return name;
    }
    return part;
  }

  async function toVdevs(nodes: Record<string, ZfsNode> = {}): Promise<Vdev[]> {
    const vdevs: Vdev[] = [];
    if (typeof nodes !== "object") return vdevs;
    // One after the other, so that the names don't depend on chance.
    for (const [key, node] of Object.entries(nodes)) {
      const kind = node.vdev_type ?? "";
      // What stays behind when somebody took a disk out of the pool on purpose.
      if (kind === "indirect" || kind === "hole") continue;
      const name = node.name ?? key;
      const guid = String(node.guid ?? node.path ?? name);
      const status = stateOf(node.state);
      const children = await toVdevs(node.vdevs);
      const parity =
        Number(/^(?:raidz|draid)(\d)/.exec(name)?.[1]) || undefined;
      vdevs.push({
        guid,
        // "raidz2-0" and "draid2:4d:7c:1s-0" say more than their type.
        type: (
          /^(raidz|draid)\d?/.exec(name)?.[0] ??
          (kind || "disk")
        ).toUpperCase(),
        status,
        stats: {
          size: node.phys_space ?? node.rep_dev_size,
          read_errors: node.read_errors,
          write_errors: node.write_errors,
          checksum_errors: node.checksum_errors,
          draid_parity: parity,
        },
        disk: children.length > 0 ? null : await nameOf(node, guid, status),
        children,
      });
    }
    return vdevs;
  }

  // The whole pool is the one entry on top.
  const root = Object.values(pool.vdevs ?? {})[0];
  const topology = {
    data: await toVdevs(root?.vdevs),
    special: await toVdevs(pool.special),
    dedup: await toVdevs(pool.dedup),
    log: await toVdevs(pool.logs),
    cache: await toVdevs(pool.l2cache),
    spare: await toVdevs(pool.spares),
  };
  const damaged = pool.msgid === "ZFS-8000-8A" || (pool.error_count ?? 0) > 0;
  return {
    known,
    reply: {
      name: pool.name,
      status: stateOf(pool.state),
      healthy: !damaged && (!pool.status || harmless.test(pool.status)),
      status_code: damaged ? "CORRUPT_DATA" : null,
      scan: scanOf(pool.scan_stats),
      topology,
    },
  };
}

/** Inside of ZFS, some states have other names than those that it shows to people. */
const stateOf = (state = "UNKNOWN") =>
  state === "CANT_OPEN" || state === "CLOSED" ? "UNAVAIL" : state;

function scanOf(scan: ZfsPool["scan_stats"]): PoolReply["scan"] {
  if (!scan) return null;
  const percent = (done = 0, all = 0) =>
    all > 0 ? Math.min(99, Math.max(0, (done / all) * 100)) : 0;
  const rebuilds = Object.values(scan.rebuild_stats ?? {}).filter(
    ({ state }) => state === "ACTIVE",
  );
  if (rebuilds.length > 0) {
    return {
      function: "RESILVER",
      state: "SCANNING",
      end_time: null,
      percentage: Math.min(
        ...rebuilds.map(({ issued, to_scan }) => percent(issued, to_scan)),
      ),
    };
  }
  return {
    function: scan.function ?? null,
    state: scan.state ?? null,
    end_time: scan.end_time ? { $date: scan.end_time * 1000 } : null,
    percentage: percent(
      scan.issued,
      (scan.to_examine ?? 0) - (scan.skipped ?? 0),
    ),
  };
}

function datasetTree(reply: unknown, pool: string): Dataset | undefined {
  const { datasets = {} } = reply as { datasets?: Record<string, ZfsDataset> };
  const found = new Map<string, Dataset>();
  for (const [id, { type, properties }] of Object.entries(datasets)) {
    // What isn't in the tree counts as system files.
    if (dockerLayer.test(id)) continue;
    const size = (name: string) => {
      const value = properties?.[name]?.value;
      return { parsed: Number.isSafeInteger(value) ? (value as number) : null };
    };
    found.set(id, {
      id,
      type: type ?? "FILESYSTEM",
      used: size("used"),
      available: size("available"),
      usedbydataset: size("usedbydataset"),
      usedbychildren: size("usedbychildren"),
      usedbysnapshots: size("usedbysnapshots"),
      usedbyrefreservation: size("usedbyrefreservation"),
      reservation: size("reservation"),
      children: [],
    });
  }
  for (const [id, dataset] of found) {
    found.get(id.slice(0, id.lastIndexOf("/")))?.children.push(dataset);
  }
  return found.get(pool);
}
