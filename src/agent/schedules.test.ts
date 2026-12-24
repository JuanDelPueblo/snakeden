import { expect, test } from "bun:test";
import type { AppReport } from "./apps/types.ts";
import { Schedules } from "./schedules.ts";

const minute = 60_000;
const app = (change: Partial<AppReport> = {}) =>
  ({
    id: "wiki",
    about: {
      jobs: [
        { name: "Often", service: "often", schedule: "*/10 * * * *" },
        { name: "By hand", service: "never" },
      ],
    },
    deployed: { commit: "a", folder: "b", at: "" },
    ...change,
  }) as AppReport;

test("runs what is due once, and again when it couldn't start", async () => {
  let now = Date.UTC(2026, 0, 1, 12, 5);
  let works = true;
  const runs: string[] = [];
  const schedules = new Schedules(
    async (app, job) => {
      runs.push(`${app} ${job}`);
      return works;
    },
    () => now,
  );
  const go = async (minutes: number, apps = [app()]) => {
    now += minutes * minute;
    await schedules.run(apps);
    return runs.splice(0).length;
  };
  expect(schedules.next([app()])).toEqual([
    { app: "wiki", job: "often", at: "2026-01-01T12:10:00.000Z" },
  ]);
  expect(await go(4)).toBe(0);
  expect(await go(1)).toBe(1);
  expect(await go(1)).toBe(0);
  // Something else changes the app at that moment.
  works = false;
  expect(await go(9)).toBe(1);
  works = true;
  expect(await go(1)).toBe(1);
  expect(await go(1)).toBe(0);

  expect(await go(10, [app({ stopped: true })])).toBe(0);
  expect(await go(10, [app({ deployed: undefined })])).toBe(0);
  // A clock that jumps ahead by days brings one run, and one that is set back brings none.
  expect(await go(3 * 24 * 60)).toBe(1);
  expect(await go(-24 * 60)).toBe(0);
  expect(await go(10)).toBe(1);
});

test("one that has to wait for its turn comes after hours too, and nobody else waits with it", async () => {
  let now = Date.UTC(2026, 0, 1, 12, 5);
  let isFree = false;
  const runs: string[] = [];
  const schedules = new Schedules(
    async (_, job) => {
      if (job === "build" && !isFree) return "later";
      runs.push(job);
      return true;
    },
    () => now,
  );
  schedules.add("wiki", "build");
  const both = app({
    about: {
      jobs: [
        { name: "Often", service: "often", schedule: "0 13 * * *" },
        { name: "Build", service: "build" },
      ],
    } as unknown as AppReport["about"],
  });
  for (let i = 0; i < 6; i++) {
    now += 25 * minute;
    await schedules.run([both]);
  }
  expect(runs).toEqual(["often"]);
  isFree = true;
  await schedules.run([both]);
  await schedules.run([both]);
  expect(runs).toEqual(["often", "build"]);
});

test("one that is off never runs by itself, also when it was about to", async () => {
  let now = Date.UTC(2026, 0, 1, 12, 5);
  const runs: string[] = [];
  const schedules = new Schedules(
    async (_, job) => runs.push(job) > 9,
    () => now,
  );
  const off = app();
  for (const job of off.about.jobs) job.isOff = true;
  now += 5 * minute;
  await schedules.run([app()]);
  expect(runs.splice(0)).toEqual(["often"]);
  schedules.add("wiki", "never");
  now += 10 * minute;
  await schedules.run([off]);
  expect(runs).toEqual([]);
  expect(schedules.next([off])).toEqual([]);
});

test("a time that comes twice or never in a night runs once", async () => {
  const program = `
    import { Schedules } from "${import.meta.dir}/schedules.ts";
    const jobs = [{ name: "a", service: "a", schedule: "30 2 * * *" }];
    const apps = [{ id: "wiki", about: { jobs }, deployed: {} }];
    let now;
    for (const day of ["2027-03-27T22:00Z", "2027-10-30T22:00Z"]) {
      now = Date.parse(day);
      const schedules = new Schedules(
        async () => { console.log(new Date(now).toISOString()); return true; },
        () => now,
      );
      for (let i = 0; i < 12 * 60; i++) { now += 60_000; await schedules.run(apps); }
    }`;
  const { stdout } = Bun.spawnSync(["bun", "-e", program], {
    env: { ...process.env, TZ: "Europe/Zurich" },
  });
  expect(stdout.toString().trim().split("\n")).toEqual([
    // The clocks go from 02:00 to 03:00, so this is 03:30.
    "2027-03-28T01:30:00.000Z",
    "2027-10-31T00:30:00.000Z",
  ]);
});
