import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiskTests } from "./disk-tests.ts";
import type { DiskReport, PoolReport } from "./protocol.ts";
import { AgentProblem } from "./system.ts";

const hour = 60 * 60_000;
const day = 24 * hour;
let folder: string;
let now: number;
let disks: DiskReport[];
let pools: Record<string, string[]>;
let begun: { day: number; hour: number; name: string; length: string }[];
let running: Map<string, { length: "short" | "long"; endsAt: number }>;
let every: { short: number; long: number };
let isBusy: boolean;
let scanning: string[];
/** Why a disk doesn't start its test. */
let refuses: Record<string, string>;
const first = new Date(2026, 0, 1, 12).getTime();

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "snakeden-tests-"));
  now = first;
  disks = [];
  pools = {};
  begun = [];
  running = new Map();
  every = { short: 7, long: 30 };
  isBusy = false;
  scanning = [];
  refuses = {};
});
afterEach(() => rmSync(folder, { recursive: true }));

function add(pool: string | undefined, ...names: string[]) {
  for (const name of names) {
    disks.push({
      ...{ id: `id-${name}`, name, sizeBytes: 1e12, kind: "hdd" },
      ...{ condition: "healthy", canTest: true },
    });
    if (pool) (pools[pool] ??= []).push(name);
  }
}
const start = () =>
  new DiskTests({
    folder,
    settings: async () => every,
    async read() {
      for (const disk of disks) {
        const test = running.get(disk.id);
        if (!test) continue;
        const { length, endsAt } = test;
        disk.selfTest =
          now < endsAt
            ? { length, progress: 0.5 }
            : { length, passed: true, at: new Date(endsAt).toISOString() };
        if (now >= endsAt) running.delete(disk.id);
      }
      return {
        disks: structuredClone(disks),
        pools: Object.entries(pools).map(([name, names]) => ({
          name,
          disks: names.map((one) => ({ name: one })),
        })) as unknown as PoolReport[],
      };
    },
    isBusy: () => isBusy,
    busyPools: async () => scanning,
    async start(id, length) {
      const { name } = disks.find((one) => one.id === id)!;
      if (refuses[name]) throw new AgentProblem(refuses[name]);
      const at = new Date(now);
      begun.push({
        ...{ day: Math.floor((now - first) / day), hour: at.getHours() },
        ...{ name, length },
      });
      const takes = length === "short" ? 2 * 60_000 : 9 * hour;
      running.set(id, { length, endsAt: now + takes });
    },
    changed() {},
    now: () => new Date(now),
  });
/** The agent begins anew each day. */
async function pass(days: number, look = 30 * 60_000) {
  const end = now + days * day;
  let tests = start();
  for (; now < end; now += look) {
    if (new Date(now).getHours() === 12) tests = start();
    await tests.look();
  }
  return tests;
}

test("each disk has a short test each week and a long one each month, at night and spread over the days", async () => {
  add("tank", "sda", "sdb", "sdc", "sdd");
  add(undefined, "nvme0n1");
  const tests = await pass(120);
  for (const { name } of disks) {
    const of = (length: string) =>
      begun.filter((one) => one.name === name && one.length === length);
    expect(of("long").length).toBeWithin(3, 5);
    // A long one takes the place of a short one.
    expect(of("short").length).toBeWithin(11, 18);
  }
  expect(begun.every((one) => one.hour < 5)).toBeTrue();
  const long = begun.filter(({ length }) => length === "long");
  expect(new Set(long.map((one) => one.day)).size).toBe(long.length);
  expect(tests.untested()).toEqual([]);
});

test("only one disk of a pool tests itself at a time", async () => {
  add("tank", ...Array.from({ length: 40 }, (_, i) => `disk${i}`));
  now = new Date(2026, 0, 2, 1).getTime();
  const tests = start();
  for (let i = 0; i < 6; i++, now += 60_000) await tests.look();
  expect(begun).toMatchObject([{ length: "long" }]);
  expect(running.size).toBe(1);
});

test("no test begins during a check of its pool, a backup or on battery", async () => {
  add("tank", "sda");
  add("other", "sdb");
  scanning = ["tank"];
  await pass(3);
  expect(new Set(begun.map(({ name }) => name))).toEqual(new Set(["sdb"]));
  begun = [];
  scanning = [];
  isBusy = true;
  await pass(3);
  expect(begun).toEqual([]);
});

test("a machine that is only on by day tests its disks then", async () => {
  add("tank", "sda", "sdb");
  for (let i = 0; i < 60; i++) {
    now = first + i * day;
    const tests = start();
    for (let j = 0; j < 8; j++, now += hour) await tests.look();
  }
  const names = begun.filter(({ length }) => length === "long");
  expect(new Set(names.map(({ name }) => name)).size).toBe(2);
});

test("what somebody has tested counts, and machine.toml can turn the tests off", async () => {
  add("tank", "sda");
  disks[0]!.selfTest = {
    ...{ length: "long", passed: true },
    at: new Date(first - day).toISOString(),
  };
  await pass(5);
  expect(begun).toEqual([]);
  every = { short: 0, long: 0 };
  await pass(60);
  expect(begun).toEqual([]);
  every = { short: 0, long: 30 };
  await pass(2);
  expect(begun).toMatchObject([{ length: "long" }]);
});

test("a disk that never manages a test is named, and doesn't keep the others from theirs", async () => {
  add("tank", "sda", "sdb");
  refuses.sda = "The disk didn't start the test. Try again later.";
  const tests = await pass(65);
  expect(begun.filter(({ length }) => length === "long").length).toBe(3);
  expect(tests.untested()).toEqual([
    { id: "id-sda", name: "sda", problem: refuses.sda },
  ]);
  refuses = {};
  expect((await pass(2)).untested()).toEqual([]);
});

test("a test that was interrupted is made again the next night", async () => {
  add("tank", "sda");
  now = new Date(2026, 0, 2, 1).getTime();
  await start().look();
  running.clear();
  disks[0]!.selfTest = { length: "long" };
  await pass(1);
  expect(begun.map(({ length }) => length)).toEqual(["long", "long"]);
});
