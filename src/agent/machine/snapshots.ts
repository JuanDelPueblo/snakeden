import type { Machine } from "../../config/machine.ts";
import type { Run } from "../run.ts";
import type { Dataset } from "./datasets.ts";
import type { Memory } from "./memory.ts";
import { lines, must } from "./programs.ts";
import { type Findings, MachineProblem, type SnapshotState } from "./types.ts";

type Entry = Machine["snapshots"][number];

/** Samba finds the snapshots of a share by these names, so shares.ts knows their form too. */
export const snapshotPrefix = "snakeden-";
export const snapshotTime = "%Y-%m-%dT%H-%M-%SZ";
const nameAt = (at: Date) =>
  snapshotPrefix + at.toISOString().slice(0, 19).replaceAll(":", "-") + "Z";
/** Says which schedule a snapshot belongs to. Only the ones that have it are ever deleted. */
const property = "snakeden:schedule";

const keyOf = ({ dataset, schedule }: Entry) =>
  `snapshot ${dataset} ${schedule}`;

/**
 * Snapshots are taken as somebody has agreed to it last, so that a smaller number in Git doesn't delete
 * anything by itself. That's why the differences here are those to the agreement.
 */
export function lookAtSnapshots(
  wanted: Entry[],
  agreed: Entry[],
  datasets: Dataset[],
): Findings {
  const found: Findings = { changes: [], problems: [] };
  // The agreement itself is what makes these.
  const make = async () => {};
  for (const entry of wanted) {
    const { dataset, schedule, keep, withChildren } = entry;
    const isPoolOpen = datasets.some(
      ({ name }) => name === dataset.split("/")[0],
    );
    if (isPoolOpen && !datasets.some(({ name }) => name === dataset)) {
      found.problems.push(
        `There can't be snapshots of ${dataset}, because the dataset doesn't exist.`,
      );
    }
    const before = agreed.find((one) => keyOf(one) === keyOf(entry));
    const details = [
      `Schedule: ${schedule}. The newest ${keep} stay.`,
      ...(withChildren ? ["The datasets below it are included."] : []),
    ];
    if (!before) {
      const title = `Take snapshots of ${dataset}`;
      found.changes.push({ title, details, make });
    } else if (before.keep !== keep || before.withChildren !== withChildren) {
      found.changes.push({
        title: `Change the snapshots of ${dataset}`,
        details,
        ...(keep < before.keep && {
          warning: `Older ones than the newest ${keep} are deleted.`,
        }),
        make,
      });
    }
  }
  for (const entry of agreed) {
    if (wanted.some((one) => keyOf(one) === keyOf(entry))) continue;
    found.changes.push({
      title: `Take no more snapshots of ${entry.dataset}`,
      details: [`Schedule: ${entry.schedule}. The ones that exist stay.`],
      make,
    });
  }
  return found;
}

const nextAfter = ({ schedule }: Entry, at: Date) =>
  Bun.cron.parse(schedule, at, {
    tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
  }) ?? undefined;

/**
 * Takes the snapshots that are due, and deletes the old ones of the same schedule. One that was missed
 * because the machine was off is taken once. The first one is taken at once, which shows that it works.
 */
export async function takeSnapshots(
  entries: Entry[],
  run: Run,
  memory: Memory,
  now: () => Date,
): Promise<void> {
  for (const entry of entries) {
    const last = memory.task(keyOf(entry));
    const next = last && nextAfter(entry, new Date(last.at));
    if (last && (!next || next > now())) continue;
    const at = now();
    try {
      await take(entry, run, at);
      await deleteOld(entry, run);
      memory.finishTask(keyOf(entry), at);
    } catch (error) {
      if (!(error instanceof MachineProblem)) throw error;
      memory.finishTask(keyOf(entry), at, error.message);
    }
  }
}

async function take(
  { dataset, schedule, withChildren }: Entry,
  run: Run,
  at: Date,
): Promise<void> {
  // Two schedules of one dataset can be due at once, and a name exists only once.
  for (let second = 0; ; second++) {
    const name = nameAt(new Date(at.getTime() + second * 1000));
    const command = [
      ...["zfs", "snapshot", ...(withChildren ? ["-r"] : [])],
      ...["-o", `${property}=${schedule}`, `${dataset}@${name}`],
    ];
    try {
      await must(run, command, `Couldn't take a snapshot of ${dataset}.`);
      return;
    } catch (error) {
      if (second > 5 || !/already exists/.test(String(error))) throw error;
    }
  }
}

/** Only what this schedule has made here, what nothing else needs, and never anything but a snapshot. */
async function deleteOld(
  { dataset, schedule, keep, withChildren }: Entry,
  run: Run,
): Promise<void> {
  const sentence = `Couldn't look for old snapshots of ${dataset}.`;
  const depth = withChildren ? ["-r"] : ["-d", "1"];
  const properties = `${property},clones,userrefs`;
  // A copy on another pool has the property too, but there it's "received" and not "local".
  const command = ["zfs", "get", "-H", "-p", "-t", "snapshot", ...depth];
  const out = await must(
    run,
    [...command, "-o", "name,property,value,source", properties, dataset],
    sentence,
    { timeoutMs: 5 * 60_000 },
  );
  const found = new Map<string, { isOurs: boolean; isFree: boolean }>();
  for (const line of lines(out)) {
    const [name = "", what, value, source] = line.split("\t");
    const one = found.get(name) ?? { isOurs: false, isFree: true };
    found.set(name, one);
    if (what === property) {
      one.isOurs = value === schedule && source === "local";
    } else if (what === "clones") {
      one.isFree &&= value === "" || value === "-";
    } else if (what === "userrefs") {
      one.isFree &&= value === "0";
    }
  }
  const ours = [...found]
    .filter(([name, { isOurs }]) => isOurs && placeOf(name))
    // The names have the time in them.
    .toSorted(([a], [b]) => (a < b ? 1 : -1));
  for (const snapshots of Map.groupBy(ours, ([name]) =>
    placeOf(name),
  ).values()) {
    for (const [name, { isFree }] of snapshots.slice(keep)) {
      if (!isFree) continue;
      await must(
        run,
        ["zfs", "destroy", name],
        `Couldn't delete the old snapshot ${name}.`,
      );
    }
  }
}

/** The dataset of a snapshot with a name as the agent gives it. */
const placeOf = (name: string) =>
  /^([^@]+)@snakeden-\d{4}-\d\d-\d\dT\d\d-\d\d-\d\dZ$/.exec(name)?.[1];

export function snapshotStates(
  entries: Entry[],
  /** Undefined when ZFS doesn't answer. */
  datasets: Dataset[] | undefined,
  memory: Memory,
  now: Date,
): SnapshotState[] {
  return entries.map((entry) => {
    const { dataset, schedule, keep } = entry;
    const last = memory.task(keyOf(entry));
    const next = nextAfter(entry, now)?.toISOString();
    const isThere = datasets?.some(({ name }) => name === dataset) ?? true;
    const problem = isThere ? last?.problem : `${dataset} isn't there.`;
    return {
      dataset,
      schedule,
      keep,
      // One that failed isn't one.
      ...(last && !last.problem && { lastAt: last.at }),
      ...(next && { nextAt: next }),
      ...(problem && { problem }),
    };
  });
}
