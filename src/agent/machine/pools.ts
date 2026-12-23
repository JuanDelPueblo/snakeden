import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { Machine } from "../../config/machine.ts";
import type { Run } from "../run.ts";
import { statusCommand } from "../zfs.ts";
import type { Dataset } from "./datasets.ts";
import type { Paths } from "./files.ts";
import type { Memory } from "./memory.ts";
import { ask, lines, must } from "./programs.ts";
import { type Findings, MachineProblem, type Planned } from "./types.ts";

/** What the system that a pool comes from can still open. docs/system-image.md explains it. */
const compatible = "openzfs-2.3-linux";
/** ZFS 2.4 brought it. A pool that has it on can't go back anyway. */
const newFeature = "feature@block_cloning_endian";
const days = 24 * 60 * 60 * 1000;

export async function lookAtPools(
  { pools }: Pick<Machine, "pools">,
  datasets: Dataset[],
  run: Run,
  paths: Paths,
  /** Also looks on all disks for pools that aren't open, which wakes them up. */
  isThorough: boolean,
): Promise<Findings> {
  const found: Findings = { changes: [], problems: [] };
  if (pools.length === 0) return found;
  const properties = await readProperties(run);
  const missing = pools.filter(
    (pool) => !datasets.some(({ name }) => name === pool),
  );
  if (missing.length > 0 && isThorough) {
    // It only reads what is written on the disks about pools.
    const closed = await ask(run, ["zpool", "import"], { timeoutMs: 120_000 });
    found.problems.push(...missing.map((pool) => missingText(pool, closed)));
  }
  for (const pool of pools) {
    const values = properties.get(pool);
    if (!values) continue;
    if (values.get("altroot") !== "/mnt") {
      found.problems.push(
        `The pool ${pool} isn't below /mnt. Run "zpool export ${pool}" and "${importCommand(pool)}" on the machine.`,
      );
    }
    if (values.get("cachefile") === "none") {
      found.changes.push(
        setProperty(run, pool, "cachefile", "/etc/zfs/zpool.cache", {
          title: `Open the pool ${pool} at every start`,
        }),
      );
    }
    if (
      values.get("compatibility") === "off" &&
      values.get(newFeature) === "disabled"
    ) {
      found.changes.push(
        setProperty(run, pool, "compatibility", compatible, {
          title: `Keep the pool ${pool} as it is`,
          details: [
            "Without this, a new feature of ZFS could be switched on, and an older system couldn't open the pool any more.",
          ],
        }),
      );
    }
  }
  for (const { name } of lockedRoots(datasets, pools)) {
    const problem = keyProblem(keyPath(name, paths));
    if (problem)
      found.problems.push(`The folder ${name} is locked. ${problem}`);
    else {
      found.changes.push({
        title: `Unlock the folder ${name}`,
        make: () => unlock(name, datasets, run, paths),
      });
    }
  }
  for (const { name } of unmounted(datasets, pools)) {
    found.changes.push({
      title: `Open the folder ${name}`,
      make: () => mount(name, run),
    });
  }
  return found;
}

/** Those that should be mounted and could be, from the top down, because the lower ones are mounted into the others. */
function unmounted(datasets: Dataset[], pools: string[]): Dataset[] {
  const missing = datasets.filter(
    ({ mountpoint, mounts, isMounted }) =>
      mountpoint && mounts === "on" && !isMounted,
  );
  return missing
    .filter(
      ({ name, isLocked, mountpoint }) =>
        !isLocked &&
        pools.includes(name.split("/")[0]!) &&
        // It would vanish under the locked one as soon as that is open.
        !missing.some(
          (one) => one.isLocked && mountpoint!.startsWith(`${one.mountpoint}/`),
        ),
    )
    .toSorted((a, b) => (a.mountpoint! < b.mountpoint! ? -1 : 1));
}

async function mount(name: string, run: Run): Promise<void> {
  await must(run, ["zfs", "mount", name], `Couldn't open the folder ${name}.`);
}

/** Each pool that is open, with its properties. */
async function readProperties(run: Run) {
  // All of them, because a ZFS that doesn't know one of the names would answer with nothing at all.
  const command = ["zpool", "get", "-H", "-o", "name,property,value", "all"];
  const out = await ask(run, command, { timeoutMs: 30_000 });
  const pools = new Map<string, Map<string, string>>();
  for (const line of lines(out)) {
    const [pool = "", property = "", value = ""] = line.split("\t");
    if (!pools.has(pool)) pools.set(pool, new Map());
    pools.get(pool)!.set(property, value);
  }
  return pools;
}

const setProperty = (
  run: Run,
  pool: string,
  property: string,
  value: string,
  words: Pick<Planned, "title" | "details">,
): Planned => ({
  ...words,
  make: async () => {
    await must(
      run,
      ["zpool", "set", `${property}=${value}`, pool],
      `Couldn't set ${property} on the pool ${pool}.`,
    );
  },
});

const importCommand = (pool: string, isForced = false) =>
  `zpool import ${isForced ? "-f " : ""}-R /mnt -o cachefile=/etc/zfs/zpool.cache ${pool}`;

/** `closed` is what "zpool import" says about the pools that it finds on the disks. */
function missingText(pool: string, closed = ""): string {
  const part = closed
    .split(/^\s*pool: /m)
    .find((text) => text.split("\n")[0]!.trim() === pool);
  if (!part) {
    return `The pool ${pool} is missing. Check that its disks are connected.`;
  }
  const state = /^\s*state: (\S+)/m.exec(part)?.[1];
  if (state !== "ONLINE" && state !== "DEGRADED") {
    return `The pool ${pool} can't be opened, because disks are missing. Check that they are connected.`;
  }
  const wasElsewhere = /last accessed by another system|hostid mismatch/i.test(
    part,
  );
  return wasElsewhere
    ? `The pool ${pool} was last used by another system. When that one is off, run "${importCommand(pool, true)}" on the machine.`
    : `The pool ${pool} isn't open. Run "${importCommand(pool)}" on the machine.`;
}

// Encryption

/** Such as keys/tank/private.key for tank/private. */
export const keyPath = (dataset: string, { data }: Pick<Paths, "data">) =>
  join(data, "keys", `${dataset}.key`);

/** The locked datasets that have a key of their own. The ones below open with them. */
const lockedRoots = (datasets: Dataset[], pools: string[]) =>
  datasets.filter(
    ({ name, isLocked, keyOf }) =>
      isLocked && keyOf === name && pools.includes(name.split("/")[0]!),
  );

function keyProblem(path: string): string | undefined {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (!file) {
    return `Put its key into ${path} on the machine, readable only for root.`;
  }
  if (!file.isFile()) return `${path} has to be a file.`;
  if (file.uid !== process.getuid!() || (file.mode & 0o077) !== 0) {
    return `Others can read its key. Run "chown root:root ${path}" and "chmod 600 ${path}" on the machine.`;
  }
  return undefined;
}

async function unlock(
  root: string,
  datasets: Dataset[],
  run: Run,
  paths: Paths,
): Promise<void> {
  const place = `file://${keyPath(root, paths)}`;
  await must(
    run,
    ["zfs", "load-key", "-L", place, root],
    `Couldn't unlock the folder ${root}.`,
  );
  const open = datasets
    .filter(({ keyOf }) => keyOf === root)
    .map((one) => ({ ...one, isLocked: false }));
  for (const { name } of unmounted(open, [root.split("/")[0]!])) {
    await mount(name, run);
  }
}

/** Opens what the machine has a key for. Returns the datasets that were locked before. */
export async function unlockAll(
  { pools }: Pick<Machine, "pools">,
  datasets: Dataset[],
  run: Run,
  paths: Paths,
): Promise<{ opened: string[]; failed: { name: string; problem: string }[] }> {
  const opened: string[] = [];
  const failed: { name: string; problem: string }[] = [];
  for (const { name } of lockedRoots(datasets, pools)) {
    if (keyProblem(keyPath(name, paths))) continue;
    try {
      await unlock(name, datasets, run, paths);
      opened.push(name);
    } catch (error) {
      if (!(error instanceof MachineProblem)) throw error;
      failed.push({ name, problem: error.message });
    }
  }
  return { opened, failed };
}

// Scrubs find damage that nobody has noticed, while the other disks can still repair it.

type Status = {
  pools?: Record<
    string,
    {
      state?: string;
      scan_stats?: { function?: string; state?: string; end_time?: number };
    }
  >;
};

/** Those that ZFS is just checking or rebuilding. */
export async function busyPools(run: Run): Promise<string[]> {
  const out = await ask(run, statusCommand, { timeoutMs: 30_000 });
  const { pools = {} } = out ? (JSON.parse(out) as Status) : {};
  return Object.entries(pools).flatMap(([name, { scan_stats: scan }]) =>
    scan?.state === "SCANNING" ? name : [],
  );
}

/**
 * Starts the check of each pool that had none for a month. It waits for the night, unless the machine
 * never seems to be on then.
 */
export async function startScrubs(
  { pools }: Pick<Machine, "pools">,
  run: Run,
  memory: Memory,
  now: Date,
): Promise<void> {
  const longest = now.getHours() < 5 ? 30 : 40;
  // One that a person has stopped doesn't start again the next night.
  const isDue = (pool: string) => {
    const last = memory.task(`scrub ${pool}`);
    // One in the future comes from a clock that was wrong.
    const age = last ? now.getTime() - Date.parse(last.at) : Infinity;
    return age < 0 || age > 7 * days;
  };
  const due = pools.filter(isDue);
  if (due.length === 0) return;
  const out = await ask(run, statusCommand, { timeoutMs: 30_000 });
  const status = out ? (JSON.parse(out) as Status) : {};
  for (const pool of due) {
    const { state, scan_stats: scan } = status.pools?.[pool] ?? {};
    if (state !== "ONLINE" || scan?.state === "SCANNING") continue;
    const isChecked = scan?.function === "SCRUB" && scan.state === "FINISHED";
    const passed = (now.getTime() - (scan?.end_time ?? 0) * 1000) / days;
    const age = isChecked && passed >= 0 ? passed : 31;
    if (age < longest) continue;
    try {
      await must(
        run,
        ["zpool", "scrub", pool],
        `Couldn't start the check of the pool ${pool}.`,
      );
      memory.finishTask(`scrub ${pool}`, now);
    } catch (error) {
      if (!(error instanceof MachineProblem)) throw error;
      memory.finishTask(`scrub ${pool}`, now, error.message);
    }
  }
}
