import { expect, test } from "bun:test";
import type { MachineSystem, SystemUpdates } from "@/core/types.ts";
import { isUpToDate, systemState, updatesNews } from "./system-status.ts";

const updates: SystemUpdates = {
  checkedAt: "2026-12-25T12:00:00.000Z",
  runs: { name: "20261204" },
  available: { id: "next", to: "20261218" },
};

test("a pending security update leads over every other update and restart", () => {
  expect(
    systemState({
      restartNeededSince: "2026-12-25T00:00:00.000Z",
      updates: {
        ...updates,
        pausedAt: "2026-12-24T00:00:00.000Z",
        available: {
          ...updates.available!,
          isDownloaded: true,
          isUrgent: true,
        },
      },
    }),
  ).toEqual({
    kind: "security-update",
    to: "20261218",
    isDownloaded: true,
    isPaused: true,
    failedBefore: false,
  });
});

test("a paused update stops the install while the security case stays first", () => {
  expect(
    systemState({
      updates: {
        ...updates,
        pausedAt: "2026-12-24T00:00:00.000Z",
      },
    }),
  ).toEqual({ kind: "paused", runs: "20261204", newest: "20261218" });
});

test("a downloaded update is ready instead of saying no restart is needed", () => {
  expect(
    systemState({
      updates: {
        ...updates,
        available: { ...updates.available!, isDownloaded: true },
      },
    }),
  ).toEqual({ kind: "update-ready", to: "20261218" });
});

test("an available update comes before a plain restart needed", () => {
  expect(
    systemState({
      restartNeededSince: "2026-12-25T00:00:00.000Z",
      updates,
    }),
  ).toEqual({
    kind: "update-available",
    to: "20261218",
    failedBefore: false,
  });
});

test("a failed check is not called up to date", () => {
  const failed = { ...updates, available: undefined, problem: "No network." };
  expect(systemState({ updates: failed })).toEqual({
    kind: "updates-problem",
    problem: "No network.",
  });
  expect(isUpToDate(failed)).toBe(false);
  expect(isUpToDate({ ...failed, problem: undefined })).toBe(true);
  expect(isUpToDate({ ...updates, checkedAt: undefined })).toBe(false);
  expect(
    isUpToDate({ ...updates, available: undefined, isRefused: true }),
  ).toBe(false);
  expect(
    isUpToDate({ ...updates, available: undefined, wentBackFrom: "20261218" }),
  ).toBe(false);
});

test("the measured system can pick the next state", () => {
  const base: Pick<MachineSystem, "updates" | "restartNeededSince"> = {
    updates: { checkedAt: "2026-12-25T12:00:00.000Z" },
  };
  expect(systemState(base)).toEqual({
    kind: "current",
    runs: undefined,
  });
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
