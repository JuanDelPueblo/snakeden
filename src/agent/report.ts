import { readFile } from "node:fs/promises";
import {
  type Block,
  createDisks,
  type DisksOptions,
  readBlocks,
} from "./disks.ts";
import { readSpace } from "./disk-space.ts";
import { type FileSystemsOptions, readFileSystems } from "./file-systems.ts";
import { readMemoryErrors } from "./memory-errors.ts";
import { parseReport, type Report } from "./protocol.ts";
import { type Run, run as runProgram } from "./run.ts";
import type { SystemUpdater } from "./system.ts";
import { createPools, type PoolsOptions } from "./zfs.ts";

export type MachineReport = Omit<
  Report,
  "agentVersion" | "architecture" | "jobs"
>;

export type ReporterOptions = {
  run?: Run;
  now?: () => number;
  readText?: (path: string) => Promise<string>;
  /** How long one part may keep the others waiting. */
  patienceMs?: number;
  readMemory?: () => Promise<number | undefined>;
  /** What os-release says about the system. */
  readRelease?: () => Promise<string>;
  /** For a container, which sees no disks: the only folder whose space it can tell. */
  onlyFolder?: string;
} & Pick<DisksOptions, "readLimit"> &
  Pick<PoolsOptions, "resolve"> &
  Pick<FileSystemsOptions, "readMounts" | "listDevices">;

/** What the den takes in one message, with room for the jobs around it. */
const largestReport = 400 * 1024;

/**
 * Reads the state of the machine. A part that fails or hangs is left out, and the others are reported.
 * Keep one for as long as the process runs, because it remembers what the disks said.
 */
export function createReporter(
  updater: SystemUpdater,
  options: ReporterOptions = {},
) {
  const {
    run = runProgram,
    now = Date.now,
    readText = (path) => readFile(path, "utf8"),
    patienceMs = 60_000,
    readMemory = () => readMemoryErrors(),
    readRelease = () => readText("/etc/os-release"),
    onlyFolder,
  } = options;
  const disks = createDisks({
    run,
    now,
    readLimit: options.readLimit,
    patienceMs: Math.min(patienceMs, 25_000),
  });
  const pools = createPools({ run, resolve: options.resolve });
  let blocks: Block[] = [];

  /** The part, or nothing when it failed or took too long. */
  async function part<T>(
    what: string,
    read: () => Promise<T>,
    longestMs = patienceMs,
  ): Promise<T | undefined> {
    let timer: Timer | undefined;
    try {
      return await Promise.race([
        read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("It took too long.")),
            longestMs,
          );
        }),
      ]);
    } catch (error) {
      console.error(`Couldn't read ${what}:`, error);
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  async function readFolder(path: string) {
    const usage = await part("the space", () => readSpace(run, path));
    return {
      ...{ disks: [], pools: [] },
      fileSystems: usage ? [{ path, usage }] : [],
    };
  }

  async function readStorage(): Promise<
    Pick<MachineReport, "disks" | "pools" | "fileSystems">
  > {
    if (onlyFolder) return await readFolder(onlyFolder);
    // Without a new list, the disks are still there.
    const current = await part("the list of disks", () => readBlocks(run));
    blocks = current ?? blocks;
    const found = (await part("the disks", () => disks.read(blocks))) ?? [];
    const foundPools =
      (await part("the pools", () => pools.read(blocks, found))) ?? [];
    // A device name may have been reused since the last successful inventory.
    const mounts = await part("the file systems", () =>
      readFileSystems(
        {
          run,
          blocks: current,
          readMounts: options.readMounts,
          resolve: options.resolve,
          listDevices: options.listDevices,
        },
        foundPools.map(({ name }) => name),
      ),
    );
    return {
      disks: found,
      pools: foundPools.map((pool) => ({
        ...pool,
        mountPath: mounts?.poolMounts.get(pool.name),
      })),
      fileSystems: mounts?.fileSystems ?? [],
    };
  }

  async function readSystem(findUpdates: boolean) {
    const [updates, restartNeededSince, previous] = await Promise.all([
      part(
        "the updates",
        () => updater.findUpdates(findUpdates),
        // Asking the server for updates takes as long as it needs.
        findUpdates ? 15 * 60_000 : patienceMs,
      ),
      part("whether a restart is needed", () => updater.restartNeededSince()),
      part("the system before", async () => updater.previous()),
    ]);
    return { updates, restartNeededSince, previous };
  }

  return {
    async read({
      findUpdates,
    }: {
      findUpdates: boolean;
    }): Promise<MachineReport> {
      const [bootId, uptime, release, storage, system, memoryErrors] =
        await Promise.all([
          readText("/proc/sys/kernel/random/boot_id"),
          readText("/proc/uptime"),
          part("the name of the system", readRelease),
          readStorage(),
          readSystem(findUpdates),
          part("the errors of the memory", readMemory),
        ]);
      const time = now();
      const seconds = Number.parseFloat(uptime);
      return fit({
        now: new Date(time).toISOString(),
        bootId: bootId.trim(),
        // Without the fractions, so that it stays the same from one report to the next.
        startedAt: new Date(
          Math.round((time - seconds * 1000) / 1000) * 1000,
        ).toISOString(),
        system: systemName(release ?? ""),
        ...storage,
        ...system,
        memoryErrors,
      });
    },

    /** Only the disks and pools, for whoever starts tests. */
    async readDisks() {
      const { disks, pools } = await readStorage();
      return { disks, pools };
    },

    startDiskTest: (id: string, length: "short" | "long") =>
      disks.startTest(id, length),
  };
}

/** os-release(5) */
function systemName(release: string): string {
  const quoted = /^PRETTY_NAME=(.*)$/m.exec(release)?.[1]?.trim() ?? "";
  const name = quoted
    .replace(/^(["'])(.*)\1$/, "$2")
    .replace(/\\(["$`\\])/g, "$1");
  return name || "Linux";
}

/**
 * Makes the report one that the den accepts. It refuses a report as a whole, so a single odd disk would
 * otherwise hide the machine.
 */
export function fit(report: MachineReport): MachineReport {
  const whole = clip(report) as MachineReport;
  const base = {
    ...whole,
    disks: [],
    fileSystems: [],
    pools: [],
    updates: undefined,
    restartNeededSince: undefined,
    previous: undefined,
    memoryErrors: undefined,
  };
  function check(part: Partial<MachineReport>): MachineReport | undefined {
    try {
      const {
        agentVersion: _,
        architecture: __,
        jobs: ___,
        ...checked
      } = parseReport({
        ...base,
        ...part,
        agentVersion: 1,
        architecture: "x64",
        jobs: [],
      });
      return checked;
    } catch (error) {
      console.error(`Left out a part of the report: ${error}`);
      return undefined;
    }
  }
  const machine = check({});
  // Nothing in it comes from a disk, so this means that the clock or Linux itself is broken.
  if (!machine) throw new Error("Couldn't read the machine.");
  const fitting: MachineReport = {
    ...machine,
    disks: whole.disks.flatMap((one) => check({ disks: [one] })?.disks ?? []),
    fileSystems: whole.fileSystems.flatMap(
      (one) => check({ fileSystems: [one] })?.fileSystems ?? [],
    ),
    pools: whole.pools
      .slice(0, 50)
      .flatMap((one) => check({ pools: [one] })?.pools ?? []),
    updates: whole.updates && check({ updates: whole.updates })?.updates,
    restartNeededSince: check({ restartNeededSince: whole.restartNeededSince })
      ?.restartNeededSince,
    previous: check({ previous: whole.previous })?.previous,
    memoryErrors: check({ memoryErrors: whole.memoryErrors })?.memoryErrors,
  };
  // Many volumes on the same array can repeat a long list of disk IDs.
  if (
    sizeOf(fitting) > largestReport &&
    sizeOf(fitting.fileSystems) > largestReport / 2
  ) {
    fitting.fileSystems = fitting.fileSystems.map(
      ({ diskIds: _, ...system }) => system,
    );
  }
  // Only a machine with thousands of folders in dozens of pools gets here. The disks matter more.
  if (sizeOf(fitting) > largestReport) {
    fitting.pools = fitting.pools.map((pool) => ({ ...pool, contents: [] }));
  }
  while (sizeOf(fitting) > largestReport && fitting.pools.length > 0) {
    fitting.pools.pop();
  }
  return fitting;
}

const sizeOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** The longest text for each field that has a tighter limit than 500. */
const longest: Record<string, number> = {
  system: 100,
  model: 100,
  serial: 100,
  from: 100,
  to: 100,
  name: 100,
  label: 200,
  path: 300,
  mountPath: 300,
};

/** Shortens texts and lists, and rounds numbers, instead of losing what they belong to. */
function clip(value: unknown, key = "", parent = ""): unknown {
  if (typeof value === "string") {
    const text = value.toWellFormed().replace(/[\p{Cc}\p{Cf}]/gu, "");
    const isLong = key === "name" && parent === "previous";
    return text.slice(0, isLong ? 200 : (longest[key] ?? 500)).toWellFormed();
  }
  if (typeof value === "number") {
    return /bytes$|^hoursOn$/i.test(key) ? Math.round(value) : value;
  }
  if (Array.isArray(value)) {
    return value.slice(0, 200).map((one) => clip(one, key, parent));
  }
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, one]) => [name, clip(one, name, key)]),
  );
}
