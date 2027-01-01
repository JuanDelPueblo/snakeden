import { expect, test } from "bun:test";
import { systemState, updatesNews } from "./system-status.ts";

test("a restart that is needed leads", () => {
  const since = "2026-12-25T00:00:00.000Z";
  expect(systemState({ restartNeededSince: since })).toEqual({
    kind: "restart-needed",
    since,
  });
  expect(systemState({})).toEqual({ kind: "current" });
});

test("updates of Debian are news, and security updates lead", () => {
  const one = { name: "bash", from: "1", to: "2" };
  const debian = { id: "a", waiting: [one], count: 1 };
  expect(updatesNews(undefined)).toBeUndefined();
  expect(updatesNews({ debian: { ...debian, waiting: [], count: 0 } })).toBe(
    undefined,
  );
  expect(updatesNews({ debian })).toBe("Update");
  const waiting = [one, { ...one, isSecurity: true as const }];
  expect(updatesNews({ debian: { ...debian, waiting, count: 2 } })).toBe(
    "Security update",
  );
});
