import { expect, test } from "bun:test";
import type { MachineLoad, Pool } from "@/core/types.ts";
import {
  fileSystemParts,
  memoryParts,
  poolParts,
  processorParts,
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

test("each entry of a pool belongs to one part, and the rest are files", () => {
  const contents: Pool["contents"] = [
    { label: "Old versions (snapshots)", bytes: 20, kind: "snapshots" },
    { label: "Jellyfin", bytes: 300, appId: "home/jellyfin" },
    { label: "Films", bytes: 100 },
    { label: "VM disks", bytes: 80, kind: "vms" },
    { label: "forgejo", bytes: 100, kind: "apps" },
    { label: "App images and system files", bytes: 50, kind: "system" },
  ];
  const pool = { contents, usage: { usedBytes: 700, totalBytes: 1000 } };
  expect(poolParts(pool as Pool)).toEqual([
    { kind: "apps", amount: 400 },
    { kind: "vms", amount: 80 },
    { kind: "files", amount: 150 },
    { kind: "snapshots", amount: 20 },
    { kind: "system", amount: 50 },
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
