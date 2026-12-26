import { expect, test } from "bun:test";
import type { BackupTarget } from "../../config/backup.ts";
import {
  alertsFor,
  isDue,
  isOld,
  isTestDue,
  nextRun,
  partsFor,
} from "./schedule.ts";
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

test("a restore test that is overdue or never completed raises an alert", () => {
  const testAt = (
    day: number,
    succeeded = true,
    message = "It's fine.",
  ): NonNullable<TargetState["test"]> => ({
    at: iso(day, 4),
    succeeded,
    item: { kind: "machine" },
    backup: "abc",
    message,
  });
  const tested = (day: number, more: Partial<TargetState> = {}) =>
    stateOf({
      ...ended(day, 4),
      goodAt: iso(day, 3),
      test: testAt(2),
      ...more,
    });
  const kinds = (state: TargetState, now: Date) =>
    alertsFor(daily, state, now).map(({ kind }) => kind);

  expect(isTestDue(tested(32), at(32, 3))).toBe(false);
  expect(isTestDue(tested(32), at(32, 4))).toBe(true);
  expect(isTestDue(stateOf(), at(1, 13))).toBe(true);
  expect(kinds(tested(33), at(33, 5))).toEqual([]);
  expect(kinds(tested(70), at(70, 5))).toEqual(["test"]);
  expect(alertsFor(daily, tested(70), at(70, 5))[0]!.text).toBe(
    'The last test of "Drive" is 68 days old.',
  );

  // A target that was added recently gets time for its first test.
  const newWithoutTest = stateOf({
    since: iso(50, 12),
    ...ended(79, 4),
    goodAt: iso(79, 3),
  });
  expect(kinds(newWithoutTest, at(80, 5))).toEqual([]);
  const oldWithoutTest = stateOf({
    since: iso(50, 12),
    ...ended(111, 4),
    goodAt: iso(111, 3),
  });
  expect(kinds(oldWithoutTest, at(112, 5))).toEqual(["test"]);
  expect(alertsFor(daily, oldWithoutTest, at(112, 5))[0]!.text).toBe(
    '"Drive" has no completed test yet.',
  );

  expect(
    kinds(tested(70, { test: testAt(2, false, "It's full.") }), at(70, 5)),
  ).toEqual(["test"]);
  expect(
    alertsFor(
      daily,
      tested(70, { test: testAt(2, false, "It's full.") }),
      at(70, 5),
    )[0]!.text,
  ).toBe('A test of the backups in "Drive" went wrong. It\'s full.');

  // A known backup failure already says why no test could run.
  expect(
    kinds(
      tested(70, {
        results: [
          {
            id: "1",
            target: "Drive",
            startedAt: iso(70, 3),
            endedAt: iso(70, 4),
            succeeded: false,
            message: "It's full.",
            items: [],
          },
        ],
        failures: 2,
      }),
      at(71, 5),
    ),
  ).toEqual(["failed"]);
  expect(kinds(stateOf(), at(112, 5))).toEqual(["late", "test"]);
});

test("a removable disk gets time to come back before its test is overdue", () => {
  const kinds = (target: BackupTarget, state: TargetState, now: Date) =>
    alertsFor(target, state, now).map(({ kind }) => kind);
  const disk90 = { ...disk, everyDays: 90 };
  const testAt = {
    at: iso(2, 4),
    succeeded: true as const,
    item: { kind: "machine" as const },
    backup: "abc",
    message: "It's fine.",
  };
  const once = stateOf({ ...ended(2, 4), goodAt: iso(2, 3), test: testAt });
  expect(kinds(disk90, once, at(70, 5))).toEqual([]);
  const recentlyUsed = stateOf({
    ...ended(189, 4),
    goodAt: iso(189, 3),
    test: testAt,
  });
  expect(kinds(disk90, recentlyUsed, at(190, 5))).toEqual(["test"]);
  const away = stateOf({
    ...ended(2, 4),
    goodAt: iso(2, 3),
    test: testAt,
  });
  expect(kinds(disk, away, at(190, 5))).toEqual(["away", "test"]);
});
