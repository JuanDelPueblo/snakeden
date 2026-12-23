import { expect, test } from "bun:test";
import type { Machine, MachineLoad, Pool } from "@/core/types.ts";
import {
  fileSystemParts,
  memoryParts,
  poolParts,
  processorParts,
  storageOf,
  visibleParts,
} from "@/web/usage-parts.ts";

const load: MachineLoad = {
  ...{ machineId: "home", threads: 4, cores: 2 },
  memory: { usedBytes: 10e9, totalBytes: 32e9 },
  apps: [
    { id: "home/a", cores: 0.5, memoryBytes: 2e9 },
    { id: "home/b", memoryBytes: 1e9 },
  ],
  vms: [{ id: "home/dev", cores: 1, memoryBytes: 4e9 }],
};

test("the system has what no app and no VM needs", () => {
  expect(processorParts(load)).toEqual([
    { kind: "apps", amount: 0.125 },
    { kind: "vms", amount: 0.25 },
    { kind: "system", amount: 0.125 },
  ]);
  expect(memoryParts({ ...load, vms: [] })).toEqual([
    { kind: "apps", amount: 3e9 },
    { kind: "system", amount: 7e9 },
  ]);
});

test("apps that do nothing for a moment stay in the list", () => {
  const idle = [{ id: "home/a", cores: 0, memoryBytes: 1e9 }];
  expect(processorParts({ ...load, apps: idle, vms: [], cores: 0 })).toEqual([
    { kind: "apps", amount: 0 },
    { kind: "system", amount: 0 },
  ]);
});

const poolOf = (contents: Pool["contents"], usedBytes: number) =>
  ({ contents, usage: { usedBytes, totalBytes: 2000 } }) as Pool;

test("each entry of a pool belongs to one part, and the rest are files", () => {
  const contents: Pool["contents"] = [
    { label: "Old versions (snapshots)", bytes: 20, kind: "snapshots" },
    { label: "Jellyfin", bytes: 300, appId: "home/jellyfin" },
    { label: "Films", bytes: 100 },
    { label: "VM disks", bytes: 80, kind: "vms" },
    { label: "forgejo", bytes: 100, kind: "apps" },
    { label: "App images and system files", bytes: 50, kind: "system" },
  ];
  expect(poolParts(poolOf(contents, 700))).toEqual([
    { kind: "apps", amount: 400 },
    { kind: "vms", amount: 80 },
    { kind: "files", amount: 150 },
    { kind: "snapshots", amount: 20 },
    { kind: "system", amount: 50 },
  ]);
});

test("space that is only reserved doesn't count as files", () => {
  const contents: Pool["contents"] = [
    { label: "Photos", bytes: 100 },
    { label: "Reserved space", bytes: 900, kind: "reserved" },
  ];
  expect(poolParts(poolOf(contents, 1000))).toEqual([
    { kind: "files", amount: 100 },
    { kind: "reserved", amount: 900 },
  ]);
});

test("a disk that nobody has counted is one part", () => {
  const usage = { usedBytes: 100, totalBytes: 1000 };
  expect(fileSystemParts({ path: "/", usage })).toEqual([
    { kind: "system", amount: 100 },
  ]);
  expect(fileSystemParts({ path: "/", usage, appBytes: 70 })).toEqual([
    { kind: "apps", amount: 70 },
    { kind: "system", amount: 30 },
  ]);
  expect(fileSystemParts({ path: "/srv", usage })).toEqual([
    { kind: "files", amount: 100 },
  ]);
});

test("the rest isn't the system while an app hasn't been counted", () => {
  const usage = { usedBytes: 100, totalBytes: 1000 };
  const counted = { appBytes: 70, isUncounted: true as const };
  expect(fileSystemParts({ path: "/", usage, ...counted })).toEqual([
    { kind: "apps", amount: 70 },
    { kind: "other", amount: 30 },
  ]);
});

test("parts that are too small to see leave their room to the others", () => {
  const parts = processorParts({
    ...{ ...load, threads: 100, cores: 1 },
    apps: [{ id: "home/a", cores: 0.08, memoryBytes: 0 }],
    vms: [{ id: "home/dev", cores: 0.17, memoryBytes: 0 }],
  });
  const kinds = (value: number) =>
    visibleParts(parts, value).map(({ kind }) => kind);
  // The machine is nearly idle, and the system does most of it.
  expect(kinds(0.01)).toEqual(["system"]);
  expect(kinds(0.08)).toEqual(["vms", "system"]);
  expect(kinds(0.5)).toEqual(["apps", "vms", "system"]);
});

test("the disk of the system isn't called like one of its parts", () => {
  const usage = { usedBytes: 1, totalBytes: 2 };
  const machine = { system: { fileSystems: [{ path: "/", usage }] } };
  const [disk] = storageOf(machine as Machine, [], true);
  expect(disk!.name).toBe("System disk");
});
