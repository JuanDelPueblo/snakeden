import { expect, test } from "bun:test";
import type { LogLine } from "../../core/types.ts";
import { LogBuffer, mostLines } from "./log-buffer.ts";

/** Line number n of a log that writes one line per second. */
const line = (n: number): LogLine => ({
  at: new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString(),
  service: "web",
  stream: "stdout",
  text: `line ${n}`,
});
const lines = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, index) => line(from + index));
const texts = (buffer: LogBuffer) =>
  [...buffer.everything()].map(({ text }) => text);
const expected = (from: number, to: number) =>
  lines(from, to).map(({ text }) => text);

test("a new connection repeats nothing and loses nothing", () => {
  const buffer = new LogBuffer();
  buffer.start(lines(0, 100), 100);
  buffer.append(lines(100, 130));
  buffer.start(lines(60, 160), 100);
  expect(texts(buffer)).toEqual(expected(0, 160));
  buffer.start(lines(60, 160), 100);
  expect(texts(buffer)).toEqual(expected(0, 160));
});

test("a new connection keeps lines that really are the same", () => {
  const buffer = new LogBuffer();
  const same = Array.from({ length: 3 }, () => line(7));
  buffer.start(same, 100);
  buffer.start([...same, line(7), line(8)], 100);
  expect(texts(buffer)).toEqual([...Array(4).fill("line 7"), "line 8"]);
});

test("a gap after a long sleep is mentioned", () => {
  const buffer = new LogBuffer();
  buffer.start(lines(0, 10), 100);
  expect(buffer.cut).toBe(false);
  buffer.start(lines(500, 600), 100);
  expect(texts(buffer)).toEqual([
    ...expected(0, 10),
    "Some lines are missing here.",
    ...expected(500, 600),
  ]);
});

test("only the newest lines stay", () => {
  const buffer = new LogBuffer();
  buffer.start(lines(0, 50), 100);
  for (let n = 50; n < 20_000; n += 7) buffer.append(lines(n, n + 7));
  expect(buffer.count).toBeGreaterThanOrEqual(mostLines);
  expect(buffer.count).toBeLessThan(mostLines + 100);
  expect(buffer.cut).toBe(true);
  const kept = texts(buffer);
  expect(kept.at(-1)).toBe("line 19999");
  expect(kept[0]).toBe(`line ${20_000 - kept.length}`);
});

test("held lines don't change, however much comes in", () => {
  const buffer = new LogBuffer();
  buffer.start(lines(0, 1000), 1000);
  buffer.hold();
  const before = buffer.chunks;
  for (let n = 1000; n < 20_000; n += 100) buffer.append(lines(n, n + 100));
  expect(buffer.chunks).toBe(before);
  expect(buffer.missed).toBe(19_000);

  buffer.release();
  const kept = texts(buffer);
  expect(kept).toEqual(expected(20_000 - kept.length, 20_000));
  expect(kept.length).toBeGreaterThanOrEqual(mostLines);

  buffer.hold();
  buffer.append(lines(20_000, 20_010));
  buffer.start(lines(19_500, 20_020), 1000);
  buffer.release();
  expect(texts(buffer).slice(-30)).toEqual(expected(19_990, 20_020));
});
