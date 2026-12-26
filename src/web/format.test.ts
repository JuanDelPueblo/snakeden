import { expect, test } from "bun:test";
import {
  formatBytes,
  formatCapacity,
  formatDay,
  formatDuration,
  formatMemory,
  formatRecoveryTime,
  formatRelative,
  formatSchedule,
  formatTime,
  formatUpcoming,
} from "@/web/format.ts";

test("copies made seconds apart have different recovery times", () => {
  const early = formatRecoveryTime("2026-06-12T09:35:12Z");
  const later = formatRecoveryTime("2026-06-12T09:35:40Z");
  expect(early).not.toBe(later);
  expect(early).toContain(":12");
  expect(later).toContain(":40");
});

test("sizes use the unit that keeps them short", () => {
  expect(formatBytes(0)).toBe("0 B");
  expect(formatBytes(999)).toBe("999 B");
  expect(formatBytes(3_210_000_000_000)).toBe("3.2 TB");
  expect(formatBytes(53_700_000_000)).toBe("54 GB");
  expect(formatBytes(12_000_000_000_000_000)).toBe("12,000 TB");
  expect(formatMemory(32 * 1024 ** 3)).toBe("32 GB");
});

test("near-full disks and memory show distinct amounts without changing ordinary capacities", () => {
  expect(formatCapacity({ usedBytes: 3.96e12, totalBytes: 4e12 })).toEqual({
    used: "3.96 TB",
    total: "4 TB",
  });
  expect(
    formatCapacity(
      { usedBytes: 15.9 * 1024 ** 3, totalBytes: 16 * 1024 ** 3 },
      true,
    ),
  ).toEqual({ used: "15.9 GB", total: "16 GB" });
  expect(formatCapacity({ usedBytes: 3.21e12, totalBytes: 4e12 })).toEqual({
    used: "3.2 TB",
    total: "4 TB",
  });
  expect(formatCapacity({ usedBytes: 4e12, totalBytes: 4e12 })).toEqual({
    used: "4 TB",
    total: "4 TB",
  });
});

test("times are told from the reader's now", () => {
  const minute = 60_000;
  expect(formatRelative(0, 59_000)).toBe("just now");
  expect(formatRelative(0, 5 * minute)).toBe("5 min ago");
  expect(formatRelative(0, 25 * 60 * minute)).toBe("yesterday");
  expect(formatRelative(3 * 60 * minute, 0)).toBe("in 3 hr");
});

test("yesterday is the day before today, not anything up to 48 hours ago", () => {
  const at = (day: number, hour: number) =>
    new Date(2026, 11, day, hour).getTime();
  expect(formatRelative(at(21, 10), at(23, 9))).toBe("2 days ago");
  expect(formatRelative(at(22, 10), at(23, 11))).toBe("yesterday");
  expect(formatRelative(at(23, 10), at(23, 9) - 86_400_000)).toBe("tomorrow");
  expect(formatRelative(at(25, 8), at(23, 9))).toBe("in 2 days");
});

test("durations show their two largest units", () => {
  expect(formatDuration(400)).toBe("under a second");
  expect(formatDuration(12_000)).toBe("12 sec");
  expect(formatDuration(3_725_000)).toBe("1 hr 2 min");
});

test("what comes next is told by the calendar", () => {
  const at = (day: number, hour: number) =>
    new Date(2026, 11, day, hour).getTime();
  const now = at(22, 22);
  const words = (time: number) =>
    formatUpcoming(time, now).replace(/ at .*/, "");
  expect(words(at(22, 23) + 1)).toBe("today");
  // Only five hours away, but on the next day.
  expect(words(at(23, 3))).toBe("tomorrow");
  expect(words(at(27, 5))).toBe("on Sunday");
  expect(words(at(29, 5))).toBe("on December 29");
  expect(formatUpcoming(now + 12 * 60_000, now)).toBe("in 12 min");
  expect(formatUpcoming(now - 1000, now)).toBe("any moment");
});

test("days are told by the calendar", () => {
  const now = new Date(2026, 0, 2, 1).getTime();
  expect(formatDay(now - 3_600_000 / 2, now)).toBe("Today");
  expect(formatDay(now - 2 * 3_600_000, now)).toBe("Yesterday");
  expect(formatDay(new Date(2025, 11, 20).getTime(), now)).toBe(
    "Saturday, December 20, 2025",
  );
});

test("a schedule shows its time like the rest of the page", () => {
  expect(formatSchedule("Every day at 03:00 and 18:30")).toBe(
    `Every day at ${formatTime("2000-01-01T03:00")} and ${formatTime("2000-01-01T18:30")}`,
  );
  expect(formatSchedule("On its own schedule (0 3 * * 1)")).toBe(
    "On its own schedule (0 3 * * 1)",
  );
});

test("a schedule by the clock of a server elsewhere is told by the clock here", () => {
  const at = (time: string) => formatTime(`2000-01-01T${time}`);
  const inPuertoRico = -4 * 60;
  // Schedules run on UTC.
  const show = (schedule: string, next: string, offset = inPuertoRico) =>
    formatSchedule(schedule, next, offset);
  expect(show("Every day at 04:00", "2026-12-23T04:00:00Z")).toBe(
    `Every day at ${at("00:00")}`,
  );
  expect(show("Every day at 3am", "2026-12-23T03:00:00Z")).toBe(
    `Every day at ${at("23:00")}`,
  );
  // 2026-12-27 is a Sunday.
  expect(show("Every Sunday at 05:00", "2026-12-27T05:00:00Z")).toBe(
    `Every Sunday at ${at("01:00")}`,
  );
  expect(show("Every Sunday at 02:30", "2026-12-27T02:30:00Z")).toBe(
    `Every Saturday at ${at("22:30")}`,
  );
  expect(show("On weekdays at 02:00", "2026-12-28T02:00:00Z")).toBe(
    `On weekdays at ${at("02:00")}, server time`,
  );
  expect(show("Every month on day 1 at 12:00", "2027-01-01T12:00:00Z")).toBe(
    `Every month on day 1 at ${at("08:00")}`,
  );
  expect(show("Every day at 04:00 and 09:00", "2026-12-23T04:00:00Z")).toBe(
    `Every day at ${at("04:00")} and ${at("09:00")}, server time`,
  );
  // Both on the same clock
  expect(show("Every day at 04:00", "2026-12-23T08:00:00Z")).toBe(
    `Every day at ${at("04:00")}`,
  );
  expect(show("Every Monday at 23:30", "2026-12-28T12:30:00Z", 11 * 60)).toBe(
    `Every Monday at ${at("23:30")}`,
  );
  expect(show("Every 15 minutes", "2026-12-23T04:15:00Z")).toBe(
    "Every 15 minutes",
  );
});
