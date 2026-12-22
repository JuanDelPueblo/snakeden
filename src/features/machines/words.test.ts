import { expect, test } from "bun:test";
import { countUpdates, describeTest, formatHoursOn } from "./words.ts";

test("updates are counted, with those for security", () => {
  const counts = [
    [1, 0],
    [1, 1],
    [3, 3],
    [14, 3],
  ] as const;
  expect(
    counts.map(([count, securityCount]) =>
      countUpdates({ count, securityCount }),
    ),
  ).toEqual([
    "1 update",
    "1 update for security",
    "3 updates, all for security",
    "14 updates, 3 for security",
  ]);
});

test("the running time of a disk has a unit that people can picture", () => {
  expect([1, 40, 700, 8800, 52_700].map(formatHoursOn)).toEqual([
    "1 hour",
    "40 hours",
    "29 days",
    "1 year",
    "6 years",
  ]);
});

test("a cancelled test neither passed nor failed", () => {
  expect(describeTest({ length: "long" })).toBe("Long test didn't finish");
  expect(describeTest({ length: "other", passed: false })).toBe("Test failed");
});
