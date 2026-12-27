import { expect, test } from "bun:test";
import type { Machine, Pool, Share, SnapshotSchedule } from "@/core/types.ts";
import { groupStorage } from "./grouping.ts";

const usage = { usedBytes: 64_000_000_000, totalBytes: 256_000_000_000 };

const host = (id: string, fileSystems = ["/"]): Machine => ({
  id,
  name: id,
  online: true,
  capabilities: ["storage"],
  system: {
    name: "AlmaLinux",
    bootId: `${id}-boot`,
    disks: [],
    fileSystems: fileSystems.map((path) => ({ path, usage })),
  },
});

const pool = (
  machineId: string,
  name: string,
  contents: Pool["contents"] = [],
): Pool => ({
  id: `${machineId}/${name}`,
  machineId,
  name,
  condition: "healthy",
  usage,
  toleratesFailures: 1,
  disks: [],
  contents,
});

const smb = (machineId: string, name: string, path: string): Share => ({
  id: `${machineId}/share ${name}`,
  machineId,
  name,
  path,
  clients: ["sam"],
  writers: ["sam"],
});

const nfs = (machineId: string, path: string): Share => ({
  id: `${machineId}/export ${path} 192.0.2.20`,
  machineId,
  path,
  clients: ["192.0.2.20"],
  writers: [],
});

const snapshot = (machineId: string, folder: string): SnapshotSchedule => ({
  id: `${machineId}/${folder} daily`,
  machineId,
  folder,
  schedule: "Every day at 04:00",
  keep: 7,
});

test("measured and unmeasured shares follow their own machine's pool", () => {
  const alpha = host("alpha");
  const beta = host("beta");
  const photos = smb("alpha", "Photos", "/mnt/tank/photos");
  const books = nfs("alpha", "/mnt/tank/library/books");
  const remotePhotos = smb("beta", "Photos", "/mnt/tank/photos");
  const pools = [
    pool("alpha", "tank", [
      { label: "Photos", bytes: 5_000_000_000, shareId: photos.id },
    ]),
    pool("beta", "tank", [
      { label: "Photos", bytes: 7_000_000_000, shareId: remotePhotos.id },
    ]),
  ];
  const shares = [photos, books, remotePhotos];

  const alphaGroups = groupStorage(alpha, pools, shares, []);
  expect(alphaGroups.pools.map(({ pool }) => pool.id)).toEqual(["alpha/tank"]);
  expect(alphaGroups.pools[0]!.shares).toEqual([photos, books]);
  expect(alphaGroups.unmatched).toEqual({ shares: [], snapshots: [] });

  const betaGroups = groupStorage(beta, pools, shares, []);
  expect(betaGroups.pools.map(({ pool }) => pool.id)).toEqual(["beta/tank"]);
  expect(betaGroups.pools[0]!.shares).toEqual([remotePhotos]);
  expect(betaGroups.unmatched).toEqual({ shares: [], snapshots: [] });
});

test("NFS, SMB and ZFS dataset snapshots sit under their pool", () => {
  const machine = host("alpha");
  const exported = nfs("alpha", "/mnt/tank/export");
  const media = smb("alpha", "Media", "/mnt/tank/media");
  const archive = smb("alpha", "Archive", "/mnt/tank2/archive");
  const photoSnapshots = snapshot("alpha", "tank/photos");
  const archiveSnapshots = snapshot("alpha", "tank2/archive");

  const result = groupStorage(
    machine,
    [pool("alpha", "tank"), pool("alpha", "tank2")],
    [exported, media, archive],
    [photoSnapshots, archiveSnapshots],
  );

  expect(
    result.pools.map(({ pool, shares, snapshots }) => ({
      pool: pool.name,
      shares: shares.map(({ id }) => id),
      snapshots: snapshots.map(({ id }) => id),
    })),
  ).toEqual([
    {
      pool: "tank",
      shares: [exported.id, media.id],
      snapshots: [photoSnapshots.id],
    },
    {
      pool: "tank2",
      shares: [archive.id],
      snapshots: [archiveSnapshots.id],
    },
  ]);
  expect(result.unmatched).toEqual({ shares: [], snapshots: [] });
});

test("pool paths match complete components, not name prefixes", () => {
  const machine = host("alpha");
  const root = nfs("alpha", "/mnt/tank");
  const nested = nfs("alpha", "/mnt/tank/photos/2026");
  const sibling = smb("alpha", "Backups", "/mnt/tank2/photos");
  const prefixed = smb("alpha", "Old", "/mnt/tank-old/photos");

  const result = groupStorage(
    machine,
    [pool("alpha", "tank"), pool("alpha", "tank2")],
    [root, nested, sibling, prefixed],
    [],
  );

  expect(result.pools[0]!.shares).toEqual([root, nested]);
  expect(result.pools[1]!.shares).toEqual([sibling]);
  expect(result.systems[0]!.shares).toEqual([]);
  expect(result.unmatched.shares).toEqual([prefixed]);
});

test("the most specific nested file system takes its shares and snapshots", () => {
  const machine = host("alpha", ["/", "/srv", "/srv/backups"]);
  const projects = nfs("alpha", "/srv/backups/projects");
  const recordings = nfs("alpha", "/srv/recordings");
  const oldBackups = nfs("alpha", "/srv/backups-old/archive");
  const photos = nfs("alpha", "/opt/photos");
  const backupSnapshots = snapshot("alpha", "/srv/backups/projects");

  const result = groupStorage(
    machine,
    [],
    [projects, recordings, oldBackups, photos],
    [backupSnapshots],
  );

  expect(
    result.systems.map(({ path, shares, snapshots }) => ({
      path,
      shares: shares.map(({ id }) => id),
      snapshots: snapshots.map(({ id }) => id),
    })),
  ).toEqual([
    { path: "/", shares: [photos.id], snapshots: [] },
    { path: "/srv", shares: [recordings.id, oldBackups.id], snapshots: [] },
    {
      path: "/srv/backups",
      shares: [projects.id],
      snapshots: [backupSnapshots.id],
    },
  ]);
  expect(result.unmatched).toEqual({ shares: [], snapshots: [] });
});

test("a missing /mnt pool is unmatched instead of on the system disk", () => {
  const machine = host("alpha");
  const archive = nfs("alpha", "/mnt/archive/photos");
  const oldTank = smb("alpha", "Old", "/mnt/tank-old");
  const missingSnapshots = snapshot("alpha", "archive/photos");

  const result = groupStorage(
    machine,
    [pool("alpha", "tank"), pool("beta", "archive")],
    [archive, oldTank],
    [missingSnapshots],
  );

  expect(result.systems[0]!.shares).toEqual([]);
  expect(result.systems[0]!.snapshots).toEqual([]);
  expect(result.pools[0]!.shares).toEqual([]);
  expect(result.pools[0]!.snapshots).toEqual([]);
  expect(result.unmatched.shares).toEqual([archive, oldTank]);
  expect(result.unmatched.snapshots).toEqual([missingSnapshots]);
});

test("folders with no matching pool or file system are unmatched", () => {
  const machine = host("alpha", []);
  const shared = smb("alpha", "Public", "/srv/public");
  const scheduled = snapshot("alpha", "gone/photos");

  expect(groupStorage(machine, [], [shared], [scheduled])).toEqual({
    systems: [],
    pools: [],
    unmatchedDisks: [],
    unmatched: { shares: [shared], snapshots: [scheduled] },
  });
});

test("an exact disk ID can back several mounts, with one destination for disk alerts", () => {
  const machine = host("alpha", ["/", "/boot", "/data", "/legacy"]);
  const system = machine.system!;
  system.disks = ["a", "b", "c", "d"].map((id) => ({
    id,
    name: `sd${id}`,
    sizeBytes: usage.totalBytes,
    kind: "ssd",
    condition: id === "b" ? "failing" : "healthy",
  }));
  system.fileSystems[0]!.diskIds = ["a"];
  system.fileSystems[1]!.diskIds = ["a"];
  system.fileSystems[2]!.diskIds = ["c", "b", "missing"];
  const elsewhere = pool("beta", "remote");
  elsewhere.disks = [
    {
      name: "sdd",
      condition: "failed",
      kind: "ssd",
      sizeBytes: usage.totalBytes,
    },
  ];
  const { systems, unmatchedDisks } = groupStorage(
    machine,
    [elsewhere],
    [],
    [],
  );
  expect(
    systems.map(({ disks }) =>
      disks.map(({ disk, primary, label }) => [disk.name, primary, label]),
    ),
  ).toEqual([
    [["sda", true, "Healthy"]],
    [["sda", false, "Healthy"]],
    [
      ["sdb", true, "Failing"],
      ["sdc", true, "Healthy"],
    ],
    [],
  ]);
  expect(unmatchedDisks.map(({ disk }) => disk.name)).toEqual(["sdd"]);
});

test("a custom ZFS mount takes its own disks, shares and dataset snapshots", () => {
  const machine = host("alpha");
  const tank = pool("alpha", "tank");
  tank.mountPath = "/srv/archive";
  const sda = {
    name: "sda",
    sizeBytes: usage.totalBytes,
    kind: "hdd" as const,
  };
  machine.system!.disks = [{ ...sda, id: "drive", condition: "healthy" }];
  tank.disks = [
    { ...sda, condition: "healthy" },
    { ...sda, name: "lost", condition: "failed" },
  ];
  const local = nfs("alpha", "/srv/archive/photos");
  const old = nfs("alpha", "/mnt/tank/old");
  const schedule = snapshot("alpha", "tank/photos");
  const groups = groupStorage(machine, [tank], [old, local], [schedule]);
  expect(groups.unmatchedDisks).toEqual([]);
  expect(
    groups.pools[0]!.disks.map(({ disk, label }) => [disk.name, label]),
  ).toEqual([
    ["lost", "Failed"],
    ["sda", "Healthy"],
  ]);
  expect(groups.pools[0]!.shares).toEqual([local]);
  expect(groups.pools[0]!.snapshots).toEqual([schedule]);
  expect(groups.unmatched.shares).toEqual([old]);
});
