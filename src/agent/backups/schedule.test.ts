import { expect, test } from "bun:test";
import type { BackupTarget } from "../../config/backup.ts";
import { alertsFor, isDue, isOld, nextRun, partsFor } from "./schedule.ts";
import type { TargetState } from "./state.ts";

const keep = { daily: 7, weekly: 5, monthly: 12 };
const daily: BackupTarget = {
  ...{ name: "Drive", kind: "rclone", path: "drive:a", keep },
  schedule: "0 3 * * *",
};
const disk: BackupTarget = {
  ...{ name: "USB", kind: "disk", uuid: "1234-ABCD", everyDays: 30, keep },
};
/** In the time zone of the machine, as the schedule. */
const at = (day: number, hour: number, minute = 0) =>
  new Date(2026, 0, day, hour, minute);
const iso = (...time: Parameters<typeof at>) => at(...time).toISOString();

function stateOf(change: Partial<TargetState> = {}): TargetState {
  const base = { name: "Drive", since: iso(1, 12), results: [], good: [] };
  return { ...base, ...change };
}
const ended = (
  day: number,
  hour: number,
  more: Partial<TargetState["results"][number]> = {},
): Partial<TargetState> => {
  const [startedAt, endedAt] = [iso(day, 3), iso(day, hour)];
  const result = {
    ...{ id: "1", target: "Drive", startedAt, endedAt },
    ...{ succeeded: true, items: [], ...more },
  };
  return { startedAt, endedAt, results: [result] };
};
const due = (state: TargetState, now: Date) => isDue(daily, state, now);

test("a new target waits for its time, and an old one for the next", () => {
  expect(due(stateOf(), at(1, 13))).toBe(false);
  expect(nextRun(daily, stateOf(), at(1, 13))).toEqual(at(2, 3));
  expect(due(stateOf(), at(2, 3))).toBe(true);
  const state = stateOf(ended(2, 4));
  expect(due(state, at(2, 23))).toBe(false);
  // Also when the machine was off at that time.
  expect(due(state, at(5, 9))).toBe(true);
});

test("a run that takes longer than a day isn't followed by one right away", () => {
  const state = stateOf({ ...ended(2, 4), endedAt: iso(4, 1) });
  expect(nextRun(daily, state, at(4, 2))).toEqual(at(4, 3));
});

test("a failed run gets another chance soon, and then less often", () => {
  const failed = (failures: number) =>
    stateOf({ ...ended(2, 4, { succeeded: false }), failures });
  expect(nextRun(daily, failed(1), at(2, 5))).toEqual(at(2, 4, 10));
  expect(nextRun(daily, failed(2), at(2, 5))).toEqual(at(2, 5));
  expect(nextRun(daily, failed(9), at(2, 5))).toEqual(at(2, 10));
});

test("an interruption starts again at once", () => {
  const interrupted = ended(2, 4, { succeeded: false, interrupted: true });
  expect(due(stateOf(interrupted), at(2, 4, 1))).toBe(true);
  // A kill leaves a beginning without an end.
  const killed = stateOf({ ...ended(2, 4), startedAt: iso(2, 9) });
  expect(due(killed, at(2, 9, 1))).toBe(true);
});

test("a clock that was wrong doesn't stop the backups", () => {
  const future = stateOf({ ...ended(2, 4), endedAt: "2099-01-01T00:00:00Z" });
  expect(due(future, at(2, 5))).toBe(true);
  expect(isOld("2099-01-01T00:00:00Z", at(2, 5), 1000)).toBe(true);
  expect(isOld(undefined, at(2, 5), 1000)).toBe(true);
  expect(isOld(iso(2, 4), at(2, 5), 2 * 3_600_000)).toBe(false);
});

test("a disk gets a backup when it comes, or when it's time", () => {
  const good = { ...stateOf(ended(2, 4)), goodAt: iso(2, 3) };
  const there = { isThere: true, isNew: false };
  const plugged = { isThere: true, isNew: true };
  const away = { isThere: false, isNew: false };
  expect(isDue(disk, good, at(3, 0), away)).toBe(false);
  expect(isDue(disk, good, at(3, 0), plugged)).toBe(true);
  expect(isDue(disk, good, at(3, 0), there)).toBe(false);
  expect(isDue(disk, stateOf(), at(3, 0), there)).toBe(true);
  expect(isDue(disk, good, new Date(2026, 1, 20), there)).toBe(true);
  const failed = { ...stateOf(ended(2, 4)), failures: 1 };
  expect(isDue(disk, failed, at(2, 4, 5), there)).toBe(false);
  expect(isDue(disk, failed, at(2, 4, 11), there)).toBe(true);
});

test("all data is read again in about two months", () => {
  expect(partsFor(daily, at(1, 0))).toBe(9);
  expect(partsFor({ ...daily, schedule: "0 3 1 * *" }, at(1, 0))).toBe(2);
  expect(partsFor(disk, at(1, 0))).toBe(2);
});

test("alerts say what is wrong, and only then", () => {
  const kinds = (target: BackupTarget, state: TargetState, now: Date) =>
    alertsFor(target, state, now).map(({ kind }) => kind);
  const good = { ...stateOf(ended(2, 4)), goodAt: iso(2, 3) };
  expect(kinds(daily, good, at(3, 5))).toEqual([]);
  expect(kinds(daily, good, at(4, 5))).toEqual(["late"]);
  expect(alertsFor(daily, good, at(4, 5))[0]!.text).toBe(
    'The last good backup in "Drive" is 2 days old.',
  );
  expect(kinds(daily, stateOf(), at(2, 5))).toEqual([]);
  expect(kinds(daily, stateOf(), at(5, 5))).toEqual(["late"]);
  // Weekends are no reason to worry.
  const weekdays = { ...daily, schedule: "0 3 * * 1-5" };
  expect(kinds(weekdays, good, at(5, 5))).toEqual([]);

  const message = "It's full.";
  const failed = (failures: number) => ({
    ...stateOf(ended(2, 4, { succeeded: false, message })),
    ...{ failures, goodAt: iso(1, 3) },
  });
  expect(kinds(daily, failed(1), at(2, 5))).toEqual([]);
  expect(alertsFor(daily, failed(2), at(2, 5))).toEqual([
    {
      kind: "failed",
      text: `The backup to "Drive" went wrong 2 times in a row. It's full.`,
    },
  ]);
  // One cause is one alert, which says how old the last good one is.
  expect(alertsFor(daily, failed(4), at(5, 5))).toEqual([
    {
      kind: "failed",
      text: `The backup to "Drive" went wrong 4 times in a row. It's full. The last good backup in "Drive" is 4 days old.`,
    },
  ]);
  expect(kinds(disk, good, new Date(2026, 1, 20))).toEqual(["away"]);
  expect(kinds(daily, { ...good, damage: "A pack." }, at(3, 5))).toEqual([
    "damaged",
  ]);
});
