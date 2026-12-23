import { expect, test } from "bun:test";
import { isSchedule } from "./schedule.ts";
import { readSchedule, writeSchedule } from "./schedule-choice.ts";

test("a schedule that is written comes back as the same choice", () => {
  for (const [fields, choice] of [
    ["5 * * * *", { every: "hour", minute: 5 }],
    ["0 4 * * *", { every: "day", hour: 4, minute: 0 }],
    ["30 5 * * 0", { every: "week", weekday: 0, hour: 5, minute: 30 }],
    ["0 4 31 * *", { every: "month", day: 31, hour: 4, minute: 0 }],
    ["*/10 * * * *", { every: "custom", fields: "*/10 * * * *" }],
    ["0 4 * * 1-5", { every: "custom", fields: "0 4 * * 1-5" }],
    ["0 4 1 1 *", { every: "custom", fields: "0 4 1 1 *" }],
    ["0 4 1 * 1", { every: "custom", fields: "0 4 1 * 1" }],
  ] as const) {
    expect(isSchedule(fields)).toBe(true);
    expect(readSchedule(fields)).toEqual(choice);
    expect(writeSchedule(choice)).toBe(fields);
  }
  // Sunday has two numbers.
  expect(readSchedule("0  4 * * 7")).toMatchObject({ weekday: 0 });
});
