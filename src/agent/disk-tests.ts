import { join } from "node:path";
import type { Machine } from "../config/machine.ts";
import type { DiskReport, OwnState, PoolReport } from "./protocol.ts";
import {
  date,
  list,
  object,
  oneOf,
  optional,
  type Shape,
  text,
} from "./shape.ts";
import { readJson, writeSafely } from "./store.ts";
import { AgentProblem } from "./system.ts";

type Length = "short" | "long";
type Every = Machine["diskTests"];

const hour = 60 * 60_000;
const day = 24 * hour;
/** Tests of one day begin within a few hours of each other. */
const sameDayMs = 20 * hour;
/** So long after its start, a test is in what the disk says. */
const startMs = 10 * 60_000;
/** The largest disks need two days. After that, a test counts as ended without a result. */
const longestTestMs = 4 * day;

const parseMemory = object({
  disks: list(
    object({
      id: text(500),
      /** When it was in the machine for the first time. */
      seenAt: date,
      /** When the last test of each kind came to an end, whatever it found. */
      short: optional(date),
      long: optional(date),
      /** The last one that began here. */
      started: optional(object({ length: oneOf("short", "long"), at: date })),
      /** Whether nobody knows yet how that one ended. */
      isOpen: optional(oneOf("yes")),
      /** When it was last asked for one, whether it began or not. */
      triedAt: optional(date),
      problem: optional(text(500)),
    }),
    1000,
  ),
});
type Memory = ReturnType<typeof parseMemory>;
type Remembered = Memory["disks"][number];

/**
 * Starts the self-tests of the disks: a short one each week and a long one each month, unless machine.toml
 * says something else. Only a few disks have their turn on each day, one of a pool at a time.
 */
export class DiskTests {
  private readonly path: string;
  private written = "";
  private late: NonNullable<OwnState["untestedDisks"]> = [];

  constructor(private readonly options: DiskTestsOptions) {
    this.path = join(options.folder, "disk-tests.json");
  }

  /** Disks that should have tested themselves long ago. */
  untested = () => this.late;

  async watch(signal: AbortSignal): Promise<void> {
    const { promise: ended, resolve } = Promise.withResolvers<void>();
    signal.addEventListener("abort", () => resolve(), { once: true });
    while (!signal.aborted) {
      await this.look().catch((error) =>
        console.error("Couldn't look after the tests of the disks:", error),
      );
      const { promise, resolve: go } = Promise.withResolvers<void>();
      const timer = setTimeout(go, this.options.everyMs ?? 15 * 60_000);
      await Promise.race([promise, ended]);
      clearTimeout(timer);
    }
  }

  async look(): Promise<void> {
    const { read, settings, isBusy, busyPools, start, changed } = this.options;
    const now = this.options.now?.() ?? new Date();
    const every = await settings();
    const { disks, pools } = await read();
    const able = disks.filter(({ canTest }) => canTest);
    const memory = this.remember(able, now);
    const poolOf = (disk: DiskReport) =>
      pools.find((pool) => pool.disks.some(({ name }) => name === disk.name))
        ?.name;

    if (!isBusy()) {
      const busy = await busyPools();
      const isTesting = (disk: DiskReport) =>
        disk.selfTest?.progress !== undefined || !!memory.get(disk.id)!.isOpen;
      for (const length of ["long", "short"] as const) {
        const due = able.filter((disk) => {
          const pool = poolOf(disk);
          return (
            disk.condition === "healthy" &&
            isDue(memory.get(disk.id)!, length, every, now) &&
            !isTesting(disk) &&
            (!pool ||
              (!busy.includes(pool) &&
                !able.some((one) => poolOf(one) === pool && isTesting(one))))
          );
        });
        // So few on each day that all of them have had their turn when the first one is due again.
        const perDay = every[length] && Math.ceil(able.length / every[length]);
        const today = [...memory.values()].filter(
          ({ started }) =>
            started?.length === length && since(started.at, now) < sameDayMs,
        );
        const [disk] = due.toSorted(
          (a, b) =>
            // One that never manages it must not take the turn of the others.
            Number(!!memory.get(a.id)!.problem) -
              Number(!!memory.get(b.id)!.problem) ||
            ageOf(memory.get(b.id)!, length, every, now) -
              ageOf(memory.get(a.id)!, length, every, now),
        );
        // The next one has its turn at the next look, which knows what this one does.
        if (!disk || today.length >= perDay) continue;
        const known = memory.get(disk.id)!;
        const at = now.toISOString();
        known.triedAt = at;
        try {
          await start(disk.id, length);
          known.started = { length, at };
          known.isOpen = "yes";
          console.log(`Began a ${length} test of the disk ${disk.name}.`);
        } catch (error) {
          if (!(error instanceof AgentProblem)) throw error;
          known.problem = error.message;
        }
        break;
      }
    }
    const json = JSON.stringify({
      disks: [...memory.values()],
    } satisfies Memory);
    if (json !== this.written) writeSafely(this.path, json);
    this.written = json;

    const before = JSON.stringify(this.late);
    this.late = able.flatMap((disk) => {
      const known = memory.get(disk.id)!;
      const length = every.long ? "long" : "short";
      const isLate =
        // Another alert speaks of one that is failing.
        disk.condition === "healthy" &&
        every[length] > 0 &&
        ageOf(known, length, every, now) > 2 * every[length] * day &&
        since(known.seenAt, now) > 2 * every[length] * day;
      if (!isLate) return [];
      const { problem } = known;
      return { id: disk.id, name: disk.name, ...(problem && { problem }) };
    });
    if (JSON.stringify(this.late) !== before) changed();
  }

  /** What is known about each disk that is here, with what it says about its last test. */
  private remember(disks: DiskReport[], now: Date): Map<string, Remembered> {
    const before = readJson(this.path, parseMemory as Shape<Memory>)?.disks;
    // One that is only gone for a while keeps its turn.
    const known = new Map(before?.slice(-500).map((one) => [one.id, one]));
    for (const { id, selfTest } of disks) {
      const one = known.get(id) ?? { id, seenAt: now.toISOString() };
      // At the end, so that those that are gone for the longest time are forgotten first.
      known.delete(id);
      known.set(id, one);
      // A clock that was wrong has written a time that is still to come.
      if (since(one.seenAt, now) < 0) one.seenAt = now.toISOString();
      const isOver = selfTest && selfTest.progress === undefined;
      const { started } = one;
      if (one.isOpen && started) {
        const age = since(started.at, now);
        const isLost = age < 0 || age > longestTestMs;
        if (!isLost && (age < startMs || !isOver)) continue;
        one.isOpen = undefined;
        if (!isLost && selfTest!.passed !== undefined) {
          one[started.length] = started.at;
          one.problem = undefined;
        } else {
          one.problem =
            "Its last test was interrupted, for example because the machine was off meanwhile.";
        }
      }
      // Somebody has started that one, or another system before this one.
      if (isOver && selfTest.passed !== undefined && selfTest.at) {
        const { length, at } = selfTest;
        if (length === "other") continue;
        const last = one[length];
        // The end of one that began here changes nothing, or every test would be some hours later.
        const isOwn =
          last === one.started?.at &&
          last !== undefined &&
          Date.parse(at) - Date.parse(last) < longestTestMs;
        if (!last || (!isOwn && since(last, now) > since(at, now))) {
          one[length] = at;
        }
      }
    }
    return known;
  }
}

const since = (at: string, now: Date) => now.getTime() - Date.parse(at);

/** A long test finds everything that a short one does. */
function ageOf(
  { seenAt, short, long }: Remembered,
  length: Length,
  every: Every,
  now: Date,
): number {
  const ages = [long, length === "short" ? short : undefined]
    .flatMap((at) => (at ? since(at, now) : []))
    .filter((age) => age >= 0);
  // One without any test has its first turn soon, but not all on the day of the installation.
  return ages.length > 0
    ? Math.min(...ages)
    : every[length] * day + Math.max(0, since(seenAt, now));
}

/** They begin at night, unless the machine never seems to be on then. */
function isDue(
  known: Remembered,
  length: Length,
  every: Every,
  now: Date,
): boolean {
  if (!every[length]) return false;
  const age = ageOf(known, length, every, now);
  const wanted = every[length] * day;
  const { triedAt } = known;
  const wasTriedToday = triedAt && Math.abs(since(triedAt, now)) < sameDayMs;
  // The hours of a test are a little later each time, and it shouldn't move by a day for that.
  const isNight = now.getHours() < 5;
  return (
    !wasTriedToday && age >= (isNight ? wanted - 6 * hour : wanted + 7 * day)
  );
}

export type DiskTestsOptions = {
  folder: string;
  settings(): Promise<Every>;
  read(): Promise<{ disks: DiskReport[]; pools: PoolReport[] }>;
  /** Whether the machine needs its disks for a backup, or runs on battery. */
  isBusy(): boolean;
  /** Pools that ZFS is just checking or rebuilding. */
  busyPools(): Promise<string[]>;
  start(id: string, length: Length): Promise<void>;
  /** `untested` says something else now. */
  changed(): void;
  now?: () => Date;
  everyMs?: number;
};
