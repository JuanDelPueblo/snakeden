import { expect, test } from "bun:test";
import { apply, plan, type Step } from "./steps.ts";

function pretendStep(id: string, state: { done: boolean }, works = true): Step {
  return {
    title: `Do ${id}`,
    needed: async () => (state.done ? [] : [`Change ${id}`]),
    apply: async () => {
      if (works) state.done = true;
    },
    settlesWithinMs: 50,
  };
}

test("only what isn't done is planned and applied, and a second run does nothing", async () => {
  const steps = [
    pretendStep("one", { done: true }),
    pretendStep("two", { done: false }),
  ];
  const planned = await plan(steps);
  expect(planned).toEqual(["Change two"]);

  const lines: string[] = [];
  expect(await apply(steps, (line) => lines.push(line))).toBe(true);
  expect(lines).toEqual(["Do two"]);
  expect(await apply(steps, (line) => lines.push(line))).toBe(false);
  expect(lines).toHaveLength(1);
});

test("a step that an earlier one has done on the way is left out", async () => {
  const shared = { done: false };
  const lines: string[] = [];
  await apply(
    [pretendStep("first", shared), pretendStep("second", shared)],
    (line) => lines.push(line),
  );
  expect(lines).toEqual(["Do first"]);
});

test("a step that still needs something stops everything after it", async () => {
  const after = { done: false };
  const run = apply(
    [
      pretendStep("broken", { done: false }, false),
      pretendStep("after", after),
    ],
    () => {},
  );
  await expect(run).rejects.toThrow(/"Do broken" didn't work.*Change broken/s);
  expect(after.done).toBe(false);
});

test("what shows a moment later counts as done", async () => {
  let doneAt = Number.POSITIVE_INFINITY;
  let looks = 0;
  const slow: Step = {
    title: "Start it",
    async needed() {
      looks++;
      return performance.now() >= doneAt ? [] : ["Start it"];
    },
    async apply() {
      doneAt = performance.now() + 250;
    },
  };
  expect(await apply([slow], () => {})).toBe(true);
  // Before, right after, and at least once more.
  expect(looks).toBeGreaterThan(2);
});
