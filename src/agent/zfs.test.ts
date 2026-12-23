import { beforeEach, expect, spyOn, test } from "bun:test";
import { translateBlocks } from "./disks.ts";
import { fixture, followLinks } from "./fixtures/read.ts";
import type { DiskReport } from "./protocol.ts";
import type { Run } from "./run.ts";
import { createPools } from "./zfs.ts";

beforeEach(() => {
  spyOn(console, "error").mockImplementation(() => {});
});

const blocks = translateBlocks(JSON.parse(fixture("lsblk/vm.out")));
const disks = blocks.map(({ parts: _, ...block }): DiskReport => ({
  ...block,
  condition: "healthy",
  temperatureC: 31,
}));

function poolsOf(status: () => string, links = "zfs/links.out") {
  const run: Run = async ([program, , , , , , , ...rest]) => ({
    code: 0,
    out:
      program === "zpool"
        ? status()
        : rest.at(-1) === "tank"
          ? fixture("zfs/list-tank.out")
          : "",
    error: "",
  });
  return createPools({ run, resolve: followLinks(links) });
}
const read = (name: string) =>
  poolsOf(() => fixture(`zfs/status-${name}.out`)).read(blocks, disks);

test("a healthy pool has its disks, its space and its contents", async () => {
  const [pool, ...others] = await read("tank");
  expect(others).toEqual([]);
  expect(pool).toMatchObject({
    name: "tank",
    condition: "healthy",
    toleratesFailures: 1,
    usage: { usedBytes: 150448128, totalBytes: 402653184 },
  });
  expect(pool!.disks[0]).toEqual({
    name: "sda",
    model: "QEMU HARDDISK",
    sizeBytes: 314572800,
    kind: "unknown",
    condition: "healthy",
    temperatureC: 31,
  });
  // Two mirrors and a spare.
  expect(pool!.disks).toHaveLength(5);
  expect(pool!.contents.map(({ label }) => label)).toEqual([
    "Media",
    "Old versions (snapshots)",
    "Reserved space",
    "jellyfin",
    // A layer of an image isn't an app.
    "App images and system files",
    "immich",
  ]);
  const sum = pool!.contents.reduce((all, { bytes }) => all + bytes, 0);
  expect(sum).toBeLessThanOrEqual(pool!.usage.usedBytes);
});

const states: [
  name: string,
  pool: string,
  condition: string,
  tolerates: number,
  problem: string | undefined,
][] = [
  [
    "tank-offline",
    "tank",
    "degraded",
    0,
    "Disk sdf in pool tank is turned off",
  ],
  ["spare-in-use", "tank", "degraded", 1, "Disk sdb in pool tank has failed"],
  // The old disk still works until the new one is ready.
  [
    "replacing",
    "tank",
    "degraded",
    1,
    "Pool tank is copying data to a new disk, 16% done",
  ],
  [
    "rebuild",
    "two",
    "degraded",
    1,
    "Pool two is copying data to a new disk, 99% done",
  ],
  ["rebuild", "one", "healthy", 0, undefined],
  ["scrub-running", "tank", "healthy", 1, undefined],
  // The two mirrors beside the RAIDZ2 can lose only one disk each.
  ["raidz2-special", "big", "healthy", 1, undefined],
  // One of them has lost it.
  ["raidz2-missing", "big", "degraded", 0, "2 disks in pool big don't work"],
  ["damaged-files", "big", "degraded", 0, "2 disks in pool big don't work"],
  ["draid", "dr", "healthy", 1, undefined],
  ["disk-errors", "one", "degraded", 0, "Some files in pool one are damaged"],
  [
    "suspended",
    "tank",
    "failed",
    0,
    "Pool tank has stopped because its disks don't answer",
  ],
];
test.each(states)(
  "%s: the pool %s is %s",
  async (name, pool, condition, tolerates, problem) => {
    const found = (await read(name)).find((one) => one.name === pool)!;
    expect(found.condition).toBe(condition as "healthy");
    expect(found.toleratesFailures).toBe(tolerates);
    expect(found.problem).toBe(problem);
    expect(found.advice === undefined).toBe(problem === undefined);
    expect(JSON.stringify(found)).not.toContain("TrueNAS");
  },
);

test("the last check of the whole pool has a date", async () => {
  expect((await read("disk-errors"))[1]!.checkedAt).toBe(
    "2026-12-22T18:11:04.000Z",
  );
  expect((await read("scrub-running"))[0]!.checkedAt).toBeUndefined();
});

test("a disk with encryption is named, not what lies on it", async () => {
  const volumes = translateBlocks(JSON.parse(fixture("lsblk/vm-volumes.out")));
  const pools = await poolsOf(
    () => fixture("zfs/status-luks.out"),
    "zfs/links-volumes.out",
  ).read(volumes, []);
  const locked = pools.find(({ name }) => name === "locked")!;
  expect(locked.disks.map(({ name }) => name)).toEqual(["sdi"]);
});

test("newer features that aren't turned on are no problem", async () => {
  const reply = JSON.parse(fixture("zfs/status-tank.out"));
  reply.pools.tank.status =
    "Some supported and requested features are not enabled on the pool.\n\tThe pool can still be used, but some features are unavailable.\n";
  const pools = poolsOf(() => JSON.stringify(reply));
  expect((await pools.read(blocks, disks))[0]!.condition).toBe("healthy");
  reply.pools.tank.status = "Something else is wrong.";
  expect((await pools.read(blocks, disks))[0]).toMatchObject({
    condition: "degraded",
    advice: 'Run "zpool status" on the machine to see more.',
  });
});

test("a disk that is in a pool twice isn't missing", async () => {
  const text = fixture("zfs/status-tank.out");
  // The spare is now a second partition of the first disk.
  const twice = text.replaceAll("0105-part1", "0101-part9");
  const [pool] = await poolsOf(() => twice).read(blocks, disks);
  expect(pool!.disks.at(-1)!.name).toBe(`${pool!.disks[0]!.name}9`);
});

test("without ZFS there are no pools, and when it stops to answer they stay", async () => {
  expect(await read("none")).toEqual([]);
  const missing: Run = () =>
    Promise.reject(Object.assign(new Error("no zpool"), { code: "ENOENT" }));
  expect(await createPools({ run: missing }).read(blocks, disks)).toEqual([]);
  // ZFS before 2.3 doesn't know the option.
  expect(await poolsOf(() => "").read(blocks, disks)).toEqual([]);

  let answer = fixture("zfs/status-tank.out");
  const pools = poolsOf(() => answer);
  const [before] = await pools.read(blocks, disks);
  answer = "";
  expect(await pools.read(blocks, disks)).toEqual([
    {
      ...before!,
      condition: "unknown",
      problem: "Pool tank doesn't answer",
      advice: "Check the disks and their cables.",
    },
  ]);
});
