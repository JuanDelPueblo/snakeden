import { expect, test } from "bun:test";
import { MinuteAverages, PastHour } from "./past-usage.ts";

test("keeps the average of each minute", () => {
  const averages = new MinuteAverages();
  const add = (seconds: number, processor: number, memory = 0.5) =>
    averages.add({ processor, memory }, 60_000 * 1000 + seconds * 1000);
  expect(add(0, 0.1)).toBe(false);
  expect(add(30, 0.4)).toBe(false);
  expect(averages.past.read()).toBeUndefined();
  expect(add(60, 0.9, 0.6)).toBe(true);
  expect(averages.past.read()).toEqual({
    ...{ newest: 1000, processor: [0.25], memory: [0.5] },
  });
  // The machine slept for two minutes.
  expect(add(240, 0.2)).toBe(true);
  expect(add(300, 0.2)).toBe(true);
  expect(averages.past.read()).toEqual({
    newest: 1004,
    processor: [0.25, 0.9, null, null, 0.2],
    memory: [0.5, 0.6, null, null, 0.5],
  });
});

test("forgets what is older than an hour", () => {
  const past = new PastHour();
  for (let minute = 0; minute < 200; minute++) {
    past.set(minute, { processor: minute / 1000, memory: 0 });
  }
  const { processor } = past.read()!;
  expect(processor).toHaveLength(60);
  expect(processor[0]).toBe(0.14);
  past.set(1000, { processor: 1, memory: 0 });
  expect(past.read()!.processor).toEqual([1]);
});
