import { expect, test } from "bun:test";
import type { App, Operation } from "../../core/types.ts";
import {
  failedVersionsOf,
  isFailedUpdate,
  resultOf,
  showsResultFirst,
} from "./result.ts";

const app: App = {
  id: "home-server/jellyfin",
  machineId: "home-server",
  name: "Jellyfin",
  state: "running",
  services: [
    { name: "jellyfin", image: "jellyfin/jellyfin:10.11.4", state: "running" },
  ],
  links: [],
  updateAvailable: false,
  actions: ["restart", "update"],
  updates: [
    {
      id: "u1",
      commit: "c1",
      url: "https://example.com",
      changes: [{ service: "jellyfin", from: "10.11.4", to: "10.11.5" }],
      major: false,
      hasNotes: false,
      failedBefore: true,
    },
  ],
};

function update(
  changes: Partial<Operation> = {},
  steps: Operation["steps"] = [],
): Operation {
  return {
    id: "change-1",
    action: "update",
    title: "Update Jellyfin to 10.11.5",
    target: { kind: "app", id: app.id, name: app.name },
    status: "failed",
    steps,
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:10.000Z",
    ...changes,
  };
}

const failedSteps: Operation["steps"] = [
  { title: "Downloading the new version", status: "succeeded" },
  { title: "Waiting until it's healthy", status: "failed" },
  { title: "Going back to the version before", status: "succeeded" },
];

test("a failed update with confirmed recovery names the running version and data", () => {
  const operation = update({ appRecovered: true }, failedSteps);
  expect(isFailedUpdate(operation)).toBe(true);
  expect(showsResultFirst(operation)).toBe(true);
  expect(resultOf(operation, app)).toEqual({
    kind: "failed-update",
    title: "Update failed. Jellyfin 10.11.4 is running again.",
    updateWord: "Failed",
    recoveryWord: "Confirmed",
    runningVersion: "10.11.4",
    failedVersion: "10.11.5",
    data: "Restored from before the update.",
    steps: failedSteps,
  });
});

test("a failed update whose recovery isn't confirmed never claims the old version runs", () => {
  const steps: Operation["steps"] = [
    { title: "Waiting until it's healthy", status: "failed" },
    { title: "Going back to the version before", status: "failed" },
  ];
  const outcome = resultOf(update({}, steps), app);
  expect(outcome).toMatchObject({
    kind: "failed-update",
    title: "Update failed. Recovery isn't confirmed.",
    recoveryWord: "Not confirmed",
    failedVersion: "10.11.5",
    data: "Not confirmed.",
  });
  expect(outcome?.title).not.toContain("running again");
  expect(outcome?.runningVersion).toBeUndefined();
  expect(resultOf(update({ status: "interrupted" }), app)).toMatchObject({
    recoveryWord: "Not confirmed",
    data: "Not confirmed.",
  });
});

test("an update that failed before recovery changed anything says so", () => {
  const steps: Operation["steps"] = [
    { title: "Downloading the new version", status: "failed" },
  ];
  const outcome = resultOf(update({}, steps), app);
  expect(outcome).toMatchObject({
    kind: "failed-update",
    title: "Update failed. Jellyfin 10.11.4 is still running.",
    updateWord: "Failed",
    recoveryWord: "Not needed",
    data: "Not changed.",
  });
});

test("an interrupted update keeps the uncertainty and the failed version", () => {
  const steps: Operation["steps"] = [
    { title: "Waiting until it's healthy", status: "failed" },
    { title: "Going back to the version before", status: "failed" },
  ];
  const outcome = resultOf(
    update({ status: "interrupted", title: "Update Jellyfin" }, steps),
    app,
  );
  expect(outcome).toMatchObject({
    kind: "failed-update",
    title: "Update didn't finish. Recovery isn't confirmed.",
    updateWord: "Didn't finish",
    failedVersion: "10.11.5",
  });
});

test("the failed version also comes from a proposal when the title has none", () => {
  expect(failedVersionsOf(app, { title: "Update Jellyfin" })).toEqual([
    "10.11.5",
  ]);
  expect(
    failedVersionsOf(app, { title: "Update Jellyfin to 10.12.0" }),
  ).toEqual(["10.12.0"]);
});

test("a return to an earlier state reports its result and data", () => {
  const operation = update({
    action: "undo",
    title: "Take Jellyfin back to an earlier state",
    status: "succeeded",
    steps: [
      { title: "Stopping the app", status: "succeeded" },
      { title: "Installing the version from that time", status: "succeeded" },
    ],
  });
  expect(resultOf(operation, app)).toEqual({
    kind: "undo",
    title: "Went back to an earlier state",
    runningVersion: "10.11.4",
    data: "Restored from the saved state.",
    steps: operation.steps,
  });
  expect(
    resultOf({ ...operation, status: "failed", problem: "Disk full." }, app),
  ).toMatchObject({
    kind: "undo",
    title: "Couldn't go back to an earlier state",
    data: "Not confirmed.",
    problem: "Disk full.",
  });
});

test("successful changes are not shown as a recovery result", () => {
  const operation = update({ status: "succeeded" }, failedSteps);
  expect(isFailedUpdate(operation)).toBe(false);
  expect(showsResultFirst(operation)).toBe(false);
  expect(resultOf(operation, app)).toBeUndefined();
});
