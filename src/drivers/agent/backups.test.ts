import { expect, test } from "bun:test";
import type { BackupsState } from "../../agent/protocol.ts";
import { aboutBackups, describeBackups } from "./backups.ts";

const at = "2026-01-01T00:00:00.000Z";
const state = (change: Partial<BackupsState> = {}): BackupsState => ({
  ...{ now: at, hasPassword: true, targets: [], items: [], vms: [] },
  ...{ disks: [], ...change },
});
const drive: BackupsState["targets"][number] = {
  ...{ name: "Drive", kind: "rclone", alerts: [] },
};
const wiki = (backups: { target: string; at?: string }[], more = {}) => ({
  ...{ item: { kind: "app" as const, app: "wiki" }, name: "Wiki", backups },
  ...more,
});
const titles = (change: Partial<BackupsState>) =>
  aboutBackups({ name: "Home" }, state(change)).map(({ title }) => title);

test("nothing is wrong before the first place is set up", () => {
  expect(titles({ items: [wiki([])] })).toEqual([]);
});

test("each thing that is wrong with a target is one alert", () => {
  const alerts = [
    { kind: "damaged" as const, text: "Repair them." },
    { kind: "late" as const, text: "It is 3 days old." },
  ];
  expect(
    aboutBackups({ name: "Home" }, state({ targets: [{ ...drive, alerts }] })),
  ).toMatchObject([
    { level: "critical", title: "Backups of Home in Drive are damaged" },
    { level: "warning", title: "Backups of Home to Drive are late" },
  ]);
});

test("what goes nowhere has no backup, unless somebody wants it so", () => {
  const targets = [drive];
  expect(titles({ targets, items: [wiki([{ target: "Drive" }])] })).toEqual([]);
  expect(titles({ targets, items: [wiki([])] })).toEqual([
    "Wiki on Home has no backup",
  ]);
  expect(titles({ targets, items: [wiki([], { isLeftOut: true })] })).toEqual(
    [],
  );
  const photos = {
    ...{ item: { kind: "folder" as const, path: "/mnt/tank/photos" } },
    ...{ name: "/mnt/tank/photos", backups: [{ target: "Drive", at }] },
    problem: "It isn't there.",
  };
  expect(titles({ targets, items: [wiki([]), photos] })).toEqual([
    "2 things on Home have no backup",
  ]);
});

test("a machine can only speak of its own apps and targets", () => {
  const { id, targets, items } = describeBackups(
    { machine: { id: "home", name: "Home" } },
    state({ targets: [drive], items: [wiki([])] }),
    ["tank"],
    undefined,
  );
  expect([id, targets[0]!.id]).toEqual(["home", "home/Drive"]);
  // Nobody knows such an app there.
  expect(items[0]!.appId).toBeUndefined();
});
