import { beforeEach, expect, spyOn, test } from "bun:test";
import { translateBlocks } from "./disks.ts";
import { chooseMounts, readFileSystems } from "./file-systems.ts";
import { fixture, followLinks } from "./fixtures/read.ts";
import type { Run } from "./run.ts";

beforeEach(() => {
  spyOn(console, "error").mockImplementation(() => {});
});

const machine = fixture("findmnt/vm.mountinfo");
const image = fixture("findmnt/by-hand/image.mountinfo");
const paths = (mounts: string, pools: string[] = []) =>
  chooseMounts(mounts, new Set(pools)).chosen.map(({ path }) => path);

test("each file system on a disk is there once", () => {
  // Btrfs is mounted four times, two of them are hidden by bind mounts.
  const { chosen, poolMounts } = chooseMounts(
    machine,
    new Set(["tank", "locked"]),
  );
  expect(poolMounts.get("tank")).toBe("/tank");
  expect(chosen.map(({ path, readOnly }) => ({ path, readOnly }))).toEqual([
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
  const { fileSystems: found } = await readFileSystems(
    { run, readMounts: async () => image, resolve: async (path) => path },
    [],
  );
  const usage = { usedBytes: 955817984, totalBytes: 7904026624 };
  expect(found).toEqual([
    { path: "/", fsType: "xfs", readOnly: false, usage },
    { path: "/boot", fsType: "ext4", readOnly: true, usage },
    { path: "/var/mnt/data", fsType: "ext4", readOnly: false, usage },
    { path: "/run/media/usb stick", fsType: "exfat", readOnly: false, usage },
  ]);
  // A server that is gone would never answer.
  expect(asked.join(" ")).not.toMatch(/nas|share|all/);
});

test("one that doesn't answer is left out alone", async () => {
  const run: Run = async (command) => {
    if (command.at(-1) === "/mnt/xfs") throw new Error("too long");
    return { code: 0, out: "4096 100 50 50\n", error: "" };
  };
  const { fileSystems: found } = await readFileSystems(
    { run, readMounts: async () => machine },
    ["tank", "locked"],
  );
  expect(found.map(({ path }) => path)).toEqual([
    "/",
    "/srv/data one",
    "/mnt/pool",
  ]);
});

const blocks = translateBlocks(JSON.parse(fixture("lsblk/vm-volumes.out")));
const diskId = (name: string) =>
  blocks.find((block) => block.name === name)!.id;
const space: Run = async () => ({
  code: 0,
  out: "4096 100 50 50\n",
  error: "",
});

test("the system image reports the same /mnt paths that shares use", async () => {
  const readMounts = async () =>
    [
      "30 1 0:38 / /var/mnt/tank rw - zfs tank rw",
      "31 1 8:1 / /var/mnt/data rw - xfs /dev/sda1 rw",
    ].join("\n");
  for (const mnt of ["/mnt", "/var/mnt"]) {
    const { poolMounts, fileSystems } = await readFileSystems(
      {
        run: space,
        readMounts,
        resolve: async () => mnt,
      },
      ["tank"],
    );
    const base = mnt === "/var/mnt" ? "/mnt" : "/var/mnt";
    expect(poolMounts.get("tank")).toBe(`${base}/tank`);
    expect(fileSystems[0]?.path).toBe(`${base}/data`);
  }
});

test("partitions on equal-size drives use the device tree, including aliases and unknown sources", async () => {
  const { fileSystems } = await readFileSystems(
    {
      blocks,
      run: space,
      readMounts: async () =>
        [
          "30 1 8:17 / / rw - xfs /dev/root rw",
          "31 1 8:1 / /data rw - ext4 /dev/sda1 rw",
          "32 1 8:33 / /other rw - ext4 /dev/missing rw",
        ].join("\n"),
      resolve: async (path) => {
        if (path === "/sys/dev/block/8:17")
          return "/sys/devices/block/sdb/sdb1";
        throw new Error("Missing link");
      },
    },
    [],
  );
  expect(fileSystems.map(({ device }) => device)).toEqual([
    "sdb1",
    "sda1",
    undefined,
  ]);
  expect(fileSystems.map(({ diskIds }) => diskIds)).toEqual([
    [diskId("sdb")],
    [diskId("sda")],
    undefined,
  ]);
});

test("all disks under a mapped volume or Btrfs file system are reported", async () => {
  const { fileSystems } = await readFileSystems(
    {
      blocks,
      run: space,
      readMounts: async () => machine,
      resolve: followLinks("zfs/links-volumes.out"),
      listDevices: async (path) =>
        path === "/sys/fs/btrfs"
          ? ["features", "11111111-0000-0000-0000-000000000001"]
          : ["sdj", "sdk"],
    },
    ["tank", "locked"],
  );
  expect(fileSystems.map(({ path, diskIds }) => [path, diskIds])).toEqual([
    ["/", [diskId("vda")]],
    ["/srv/data one", [diskId("sdg"), diskId("sdh")]],
    ["/mnt/pool", [diskId("sdj"), diskId("sdk")]],
    ["/mnt/xfs", [diskId("vdb")]],
  ]);
});
