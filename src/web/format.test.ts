import { expect, test } from "bun:test";
import {
  formatBytes,
  formatDuration,
  formatMemory,
  formatRelative,
} from "@/web/format.ts";

test("sizes use the unit that keeps them short", () => {
  expect(formatBytes(0)).toBe("0 B");
  expect(formatBytes(999)).toBe("999 B");
  expect(formatBytes(3_210_000_000_000)).toBe("3.2 TB");
  expect(formatBytes(53_700_000_000)).toBe("54 GB");
  expect(formatBytes(12_000_000_000_000_000)).toBe("12,000 TB");
  expect(formatMemory(32 * 1024 ** 3)).toBe("32 GB");
});

test("times are told from the reader's now", () => {
  const minute = 60_000;
  expect(formatRelative(0, 59_000)).toBe("just now");
  expect(formatRelative(0, 5 * minute)).toBe("5 min ago");
  expect(formatRelative(0, 25 * 60 * minute)).toBe("yesterday");
  expect(formatRelative(3 * 60 * minute, 0)).toBe("in 3 hr");
});

test("durations show their two largest units", () => {
  expect(formatDuration(400)).toBe("under a second");
  expect(formatDuration(12_000)).toBe("12 sec");
  expect(formatDuration(3_725_000)).toBe("1 hr 2 min");
});
