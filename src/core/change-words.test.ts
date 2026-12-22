import { expect, test } from "bun:test";
import { describeChange } from "./change-words.ts";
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
