import { expect, test } from "bun:test";
import { MinuteAverages, minuteMs, PastHour } from "./past-usage.ts";

const both = (share: number) => ({ processor: share, memory: share });
const processors = (past: PastHour, minute: number) =>
  past.read(minute * minuteMs)?.averages.map((one) => one && one.processor);

test("keeps the average and the highest moment of each minute", () => {
  const averages = new MinuteAverages();
  const at = (seconds: number) => 1000 * minuteMs + seconds * 1000;
  const add = (seconds: number, processor: number, memory = 0.5) =>
    averages.add({ processor, memory }, at(seconds));
  expect(add(0, 0.1)).toBe(false);
  expect(add(30, 0.4)).toBe(false);
  expect(averages.past.read(at(30))).toBeUndefined();
  expect(add(60, 0.9, 0.6)).toBe(true);
  expect(averages.past.read(at(60))).toEqual({
    newest: 1000,
    averages: [{ processor: 0.25, memory: 0.5 }],
    peaks: [{ processor: 0.4, memory: 0.5 }],
    highest: { processor: 0.4, memory: 0.5 },
  });
  // The machine slept for two minutes.
  expect(add(240, 0.2)).toBe(true);
  expect(add(300, 0.2)).toBe(true);
  expect(processors(averages.past, 1005)).toEqual([0.25, 0.9, null, null, 0.2]);
});

test("forgets what is older than an hour", () => {
  const past = new PastHour();
  for (let minute = 0; minute < 200; minute++) {
    past.set(minute, both(minute / 1000));
  }
  const all = processors(past, 200)!;
  expect(all).toHaveLength(60);
  expect(all[0]).toBe(0.14);
  past.set(1000, both(1));
  expect(processors(past, 1001)).toEqual([1]);
});

test("a machine that was away for a while ends with a gap", () => {
  const past = new PastHour();
  past.set(100, both(0.1));
  expect(processors(past, 103)).toEqual([0.1]);
  expect(processors(past, 105)).toEqual([0.1, null, null]);
  expect(processors(past, 200)).toBeUndefined();
});

test("a clock that was wrong hides nothing that comes later", () => {
  const past = new PastHour();
  for (let minute = 220; minute < 230; minute++) past.set(minute, both(0.9));
  expect(processors(past, 230)).toHaveLength(10);
  // It was two hours ahead, and is right now.
  past.set(110, both(0.1));
  past.set(111, both(0.1));
  expect(processors(past, 112)).toEqual([0.1, 0.1]);
  expect(past.read(112 * minuteMs)!.highest.processor).toBe(0.1);
});

test("the highest moment stays for an hour, and is known before its minute is over", () => {
  const past = new PastHour();
  past.set(100, both(0.2), both(0.3));
  past.note(both(0.8), 101.2 * minuteMs);
  const highest = (minute: number) =>
    past.read(minute * minuteMs)?.highest.processor;
  expect(highest(101.3)).toBe(0.8);
  past.note(both(0.1), 101.5 * minuteMs);
  expect(highest(101.6)).toBe(0.8);
  // The machine hasn't seen it, because its own look was at another moment.
  past.set(101, both(0.2), both(0.8));
  past.set(150, both(0.1));
  expect(highest(151)).toBe(0.8);
  expect(highest(162)).toBe(0.1);
});
