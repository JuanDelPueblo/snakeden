import { expect, test } from "bun:test";
import type { Automation, Operation } from "@/core/types.ts";
import { lastResult } from "@/web/last-result.ts";

const backup: Automation = { id: "backup", name: "Backup", running: false };
const at = (hour: number) => `2026-05-30T0${hour}:00:00.000Z`;

const run = (
  status: Operation["status"],
  finishedAt?: string,
  problem?: string,
): Operation => ({
  id: "1",
  action: "run",
  title: "Run Backup",
  target: { kind: "automation", id: "backup", name: "Backup" },
  status,
  steps: [],
  startedAt: at(1),
  finishedAt,
  problem,
});

test("the newer of a run from here and any other run counts", () => {
  const worked = { ...backup, lastRun: { at: at(3), succeeded: true } };
  // The other system couldn't be reached, so it doesn't know about this run.
  expect(lastResult(worked, [run("failed", at(4), "No answer.")])).toEqual({
    ...{ at: at(4), startedAt: at(1) },
    succeeded: false,
    problem: "No answer.",
  });
  expect(lastResult(worked, [run("failed", at(2), "No answer.")])).toEqual(
    worked.lastRun,
  );
  expect(lastResult(worked, [run("interrupted")])).toEqual(worked.lastRun);
  expect(lastResult(backup, [])).toBeUndefined();
  // Nobody needs to look at what somebody has ended on purpose.
  expect(lastResult(backup, [run("stopped", at(4))])?.stopped).toBeTrue();
});

test("a run from before belongs to another one with the same name", () => {
  const again = { ...backup, since: at(5) };
  expect(lastResult(again, [run("failed", at(4))])).toBeUndefined();
  expect(lastResult(again, [run("failed", at(6))])?.at).toBe(at(6));
});
