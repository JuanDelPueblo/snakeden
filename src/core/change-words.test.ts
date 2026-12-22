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

test("going back names the version that comes back", () => {
  const all = (["running", "succeeded", "failed", "interrupted"] as const).map(
    (status) => ({
      ...operation("Take Wiki back to 1.9", "Wiki", status),
      action: "undo",
    }),
  );
  expect(all.map(describeChange)).toEqual([
    "Taking Wiki back to 1.9",
    "Wiki went back to 1.9",
    "Couldn't take Wiki back to 1.9",
    "Taking Wiki back to 1.9 didn't finish",
  ]);
  expect(all.map(describeChangeHere)).toEqual([
    "Going back",
    "Went back",
    "Couldn't go back",
    "Going back didn't finish",
  ]);
});

test("giving up going back says so", () => {
  const stop = {
    ...operation("Stop taking Wiki back", "Wiki", "succeeded"),
    action: "stop-undo",
  };
  expect(describeChange(stop)).toBe("Stopped going back for Wiki");
  expect(describeChangeHere(stop)).toBe("Stopped going back");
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
        "Install updates on",
        "Go back to the previous system on",
        "Update SnakeDen's program on",
        "Restart",
        "Remove",
      ].map((title, index) => ({
        ...operation(`${title} Home server`, "Home server", status),
        action: [
          "install-updates",
          "go-back",
          "update-helper",
          "restart",
          "remove",
        ][index]!,
      })),
  );
  expect(all.map((some) => some.map(describeChange))).toEqual([
    [
      "Installing updates on Home server",
      "Going back to the previous system on Home server",
      "Updating SnakeDen's program on Home server",
      "Restarting Home server",
      "Removing Home server",
    ],
    [
      "Installed updates on Home server",
      "Went back to the previous system on Home server",
      "Updated SnakeDen's program on Home server",
      "Home server restarted",
      "Home server removed",
    ],
    [
      "Couldn't install updates on Home server",
      "Couldn't go back to the previous system on Home server",
      "Couldn't update SnakeDen's program on Home server",
      "Couldn't restart Home server",
      "Couldn't remove Home server",
    ],
    [
      "Installing updates on Home server didn't finish",
      "Going back to the previous system on Home server didn't finish",
      "Updating SnakeDen's program on Home server didn't finish",
      "Restarting Home server didn't finish",
      "Removing Home server didn't finish",
    ],
  ]);
  expect(all.map((some) => describeChangeHere(some[0]!))).toEqual([
    "Installing updates",
    "Installed updates",
    "Couldn't install updates",
    "Installing updates didn't finish",
  ]);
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
