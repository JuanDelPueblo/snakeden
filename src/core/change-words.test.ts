import { expect, test } from "bun:test";
import {
  describeChange,
  describeChangeHere,
  restartedWithout,
} from "./change-words.ts";
import type { Operation } from "./types.ts";

const operation = (
  title: string,
  name: string,
  status: Operation["status"],
): Operation => ({
  id: "1",
  action: title.split(" ")[0]!.toLowerCase(),
  title,
  target: { kind: "app", id: name, name },
  status,
  steps: [],
  startedAt: "",
});

test("backup selection and disk changes name the affected machine or VM", () => {
  const example = (action: string, name: string, status: Operation["status"]) =>
    describeChange({ ...operation("Change", name, status), action });
  expect(example("change-backup-selection", "Lab", "succeeded")).toBe(
    "Changed the backup selection on Lab",
  );
  expect(example("restore-vm", "Lab VM", "failed")).toBe(
    "Couldn't restore the disk for Lab VM",
  );
  expect(example("rollback-vm", "Lab VM", "succeeded")).toBe(
    "Switched back to the previous disk for Lab VM",
  );
});

test("every kind of change ends in a sentence that names it as it is spelled", () => {
  const all = [
    operation("Restart Jellyfin", "Jellyfin", "running"),
    operation("Restart immich", "immich", "succeeded"),
    operation("Restart Jellyfin", "Jellyfin", "failed"),
    operation("Stop Jellyfin", "Jellyfin", "interrupted"),
    operation("Run Back up", "Back up", "succeeded"),
    operation("Run Back up", "Back up", "failed"),
    operation("Apply changes from lab", "lab", "succeeded"),
    operation("Apply changes from lab", "lab", "failed"),
    ...(["running", "succeeded", "failed", "interrupted"] as const).map(
      (status) => ({
        ...operation("Change the settings of Wiki", "Wiki", status),
        action: "settings",
      }),
    ),
  ];
  expect(all.map(describeChange)).toEqual([
    "Restarting Jellyfin",
    "immich restarted",
    "Couldn't restart Jellyfin",
    "Stopping Jellyfin didn't finish",
    "Back up finished",
    "Back up failed",
    "Changes from lab applied",
    "Couldn't apply changes from lab",
    "Changing the settings of Wiki",
    "Changed the settings of Wiki",
    "Couldn't change the settings of Wiki",
    "Changing the settings of Wiki didn't finish",
  ]);
});

test("a change to a machine reads naturally however it ends", () => {
  const all = (["running", "succeeded", "failed", "interrupted"] as const).map(
    (status) =>
      [
        "Download the update for",
        "Go back to an older system on",
        "Update SnakeDen's program on",
        "Restart",
        "Remove",
      ].map((title, index) => ({
        ...operation(`${title} Home server`, "Home server", status),
        action: [
          "download-update",
          "go-back",
          "update-agent",
          "restart",
          "remove",
        ][index]!,
      })),
  );
  expect(all.map((some) => some.map(describeChange))).toEqual([
    [
      "Downloading the update for Home server",
      "Going back to an older system on Home server",
      "Updating SnakeDen's program on Home server",
      "Restarting Home server",
      "Removing Home server",
    ],
    [
      "Downloaded the update for Home server",
      "Went back to an older system on Home server",
      "Updated SnakeDen's program on Home server",
      "Home server restarted",
      "Home server removed",
    ],
    [
      "Couldn't download the update for Home server",
      "Couldn't go back to an older system on Home server",
      "Couldn't update SnakeDen's program on Home server",
      "Couldn't restart Home server",
      "Couldn't remove Home server",
    ],
    [
      "Downloading the update for Home server didn't finish",
      "Going back to an older system on Home server didn't finish",
      "Updating SnakeDen's program on Home server didn't finish",
      "Restarting Home server didn't finish",
      "Removing Home server didn't finish",
    ],
  ]);
  expect(all.map((some) => describeChangeHere(some[0]!))).toEqual([
    "Downloading the update",
    "Downloaded the update",
    "Couldn't download the update",
    "Downloading the update didn't finish",
  ]);
});

test("a failed update only announces confirmed recovery", () => {
  const update = operation("Update Jellyfin", "Jellyfin", "failed");
  expect(describeChange(update)).toBe("Couldn't update Jellyfin");
  update.appRecovered = true;
  expect(describeChange(update)).toBe(
    "Couldn't update Jellyfin. Previous app state restored",
  );
  expect(describeChangeHere(update)).toBe(
    "Couldn't update. Previous app state restored",
  );
});

test("a restart that some apps didn't survive says so", () => {
  const outcome = restartedWithout("Home server", ["Photos"]);
  const restart = {
    ...operation("Restart Home server", "Home server", "failed"),
    action: "restart",
    outcome,
  };
  expect(describeChange(restart)).toBe(
    "Home server restarted, but Photos didn't start",
  );
  expect(describeChangeHere(restart)).toBe(describeChange(restart));
  expect(restartedWithout("Home server", ["Photos", "Films"])).toBe(
    "Home server restarted, but Photos and Films didn't start",
  );
  expect(restartedWithout("Home server", ["A", "B", "C", "D"])).toBe(
    "Home server restarted, but 4 apps didn't start",
  );
});
