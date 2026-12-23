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
