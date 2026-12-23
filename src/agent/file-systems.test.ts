import { beforeEach, expect, spyOn, test } from "bun:test";
import { chooseMounts, readFileSystems } from "./file-systems.ts";
import { fixture } from "./fixtures/read.ts";
import type { Run } from "./run.ts";

beforeEach(() => {
  spyOn(console, "error").mockImplementation(() => {});
});

const machine = fixture("findmnt/vm.mountinfo");
const image = fixture("findmnt/by-hand/image.mountinfo");
const paths = (mounts: string, pools: string[] = []) =>
  chooseMounts(mounts, new Set(pools)).map(({ path }) => path);

test("each file system on a disk is there once", () => {
  // Btrfs is mounted four times, two of them are hidden by bind mounts.
  expect(chooseMounts(machine, new Set(["tank", "locked"]))).toEqual([
    { path: "/", readOnly: false },
    { path: "/srv/data one", readOnly: false },
    { path: "/mnt/pool", readOnly: false },
    { path: "/mnt/xfs", readOnly: true },
  ]);
});

test("a pool that nobody reports is there once too", () => {
  expect(paths(machine)).toContain("/tank");
  expect(
    paths(machine, ["locked"]).filter((path) => /tank/.test(path)),
  ).toEqual(["/tank"]);
  expect(paths(machine, ["locked"])).not.toContain("/locked");
});

test("Btrfs without its top folder is shown where the system is", () => {
  const mounts = [
    "30 1 0:30 /@home /home rw - btrfs /dev/sda2 rw,subvol=/@home",
    "29 1 0:30 /@ / rw - btrfs /dev/sda2 rw,subvol=/@",
  ].join("\n");
  expect(paths(mounts)).toEqual(["/"]);
});

test("an image has one file system, and nothing from the network", async () => {
  const asked: string[] = [];
  const run: Run = async (command) => {
    asked.push(command.at(-1)!);
    // Numbers of a real ext4, which keeps 5% for root.
    return { code: 0, out: "4096 2038647 1805293 1696340\n", error: "" };
  };
  const found = await readFileSystems(
    { run, readMounts: async () => image },
    [],
  );
  const usage = { usedBytes: 955817984, totalBytes: 7904026624 };
  expect(found).toEqual([
    { path: "/", readOnly: false, usage },
    { path: "/boot", readOnly: true, usage },
    { path: "/var/mnt/data", readOnly: false, usage },
    { path: "/run/media/usb stick", readOnly: false, usage },
  ]);
  // A server that is gone would never answer.
  expect(asked.join(" ")).not.toMatch(/nas|share|all/);
});

test("one that doesn't answer is left out alone", async () => {
  const run: Run = async (command) => {
    if (command.at(-1) === "/mnt/xfs") throw new Error("too long");
    return { code: 0, out: "4096 100 50 50\n", error: "" };
  };
  const found = await readFileSystems(
    { run, readMounts: async () => machine },
    ["tank", "locked"],
  );
  expect(found.map(({ path }) => path)).toEqual([
    "/",
    "/srv/data one",
    "/mnt/pool",
  ]);
});
