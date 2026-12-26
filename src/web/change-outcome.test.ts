import type { Operation } from "@/core/types.ts";
import { expect, test } from "bun:test";
import { describeChangeOutcome } from "@/web/change-outcome.ts";

const update = (overrides: Partial<Operation> = {}): Operation => ({
  id: "operation-1",
  action: "update",
  title: "Update Jellyfin",
  target: { kind: "app", id: "home-server/jellyfin", name: "Jellyfin" },
  status: "failed",
  steps: [],
  startedAt: "2026-12-26T10:00:00.000Z",
  finishedAt: "2026-12-26T10:00:14.000Z",
  ...overrides,
});

test("a failed update tells its result apart from confirmed recovery", () => {
  const confirmed = update({
    appRecovered: true,
    steps: [
      { title: "Waiting until it's healthy", status: "failed" },
      { title: "Going back to the version before", status: "succeeded" },
    ],
  });
  expect(describeChangeOutcome(confirmed)).toEqual({
    headline: "Couldn't update Jellyfin",
    recovery: "restored",
  });
});

test("a recovery that didn't finish is not confirmed", () => {
  const unfinished = update({
    steps: [
      { title: "Waiting until it's healthy", status: "failed" },
      { title: "Going back to the version before", status: "failed" },
    ],
  });
  expect(describeChangeOutcome(unfinished)).toEqual({
    headline: "Couldn't update Jellyfin",
    recovery: "unconfirmed",
  });
  expect(
    describeChangeOutcome(
      update({
        status: "interrupted",
        steps: [{ title: "Installing the new version", status: "failed" }],
      }),
    ),
  ).toEqual({
    headline: "Updating Jellyfin didn't finish",
    recovery: "unconfirmed",
  });
});

test("a finished step alone cannot prove recovery in an older entry", () => {
  const older = update({
    steps: [
      { title: "Waiting until it's healthy", status: "failed" },
      { title: "Going back to the version before", status: "succeeded" },
    ],
  });
  expect(describeChangeOutcome(older)).toEqual({
    headline: "Couldn't update Jellyfin",
    recovery: "unconfirmed",
  });
});

test("a failure before any change began has nothing to recover", () => {
  const download = update({
    steps: [{ title: "Downloading the new version", status: "failed" }],
  });
  expect(describeChangeOutcome(download)).toEqual({
    headline: "Couldn't update Jellyfin",
  });
  const restart = update({
    action: "restart",
    title: "Restart Jellyfin",
    steps: [{ title: "Waiting until it's healthy", status: "failed" }],
  });
  expect(describeChangeOutcome(restart)).toEqual({
    headline: "Couldn't restart Jellyfin",
  });
});

test("a recovery that failed after some work is not confirmed", () => {
  const stuck = update({
    steps: [
      { title: "Downloading the new version", status: "succeeded" },
      { title: "Waiting until it's healthy", status: "failed" },
    ],
  });
  expect(describeChangeOutcome(stuck)).toEqual({
    headline: "Couldn't update Jellyfin",
    recovery: "unconfirmed",
  });
});

test("a custom outcome keeps its words and successful changes have no recovery", () => {
  const outcome = update({
    action: "restart",
    target: { kind: "machine", id: "home-server", name: "Home server" },
    title: "Restart Home server",
    outcome: "Home server restarted, but Photos didn't start",
  });
  expect(describeChangeOutcome(outcome)).toEqual({
    headline: "Home server restarted, but Photos didn't start",
  });
  const done = update({
    status: "succeeded",
    steps: [{ title: "Downloading the new version", status: "succeeded" }],
  });
  expect(describeChangeOutcome(done)).toEqual({ headline: "Jellyfin updated" });
});
