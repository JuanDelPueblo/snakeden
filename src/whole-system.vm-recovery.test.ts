import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { read } from "./config/change-machine.ts";
import type { DenState, Operation, Vm } from "./core/types.ts";
import { type VmRecovery } from "./features/backups/vm-copy-api.ts";
import type { SelectionOptions } from "./features/backups/selection.ts";
import { machineId, wholeSystem, type WholeSystem } from "./whole-system.ts";

const toml = `pools = ["tank", "vault"]

[network]
address = "192.0.2.10/24"
gateway = "192.0.2.1"
dns = []
bridge = "br0"

[[vm]]
name = "dev"
cpus = 2
memory = "2GiB"
disk = "tank/vms/dev"
mac = "02:00:00:12:34:56"
autostart = true

[[backup.target]]
name = "Vault"
kind = "folder"
path = "/mnt/vault/backups"
schedule = "0 3 * * *"
`;
const vmId = `${machineId}/dev`;
const originalDisk = "tank/vms/dev";
const originalBackup = "vault/vms";

let system: WholeSystem;
let firstGoodAt = "";
let originalCopy: { name: string; guid: string; at: string };

beforeAll(async () => {
  system = await wholeSystem(
    { [`${machineId}/machine.toml`]: toml },
    {
      environment: { FAKE_VM_RECOVERY: "1" },
      patienceMs: 15_000,
    },
  );
  await system.join();
  system.startAgent();
  await system.until(
    ({ machines }) => machines[0]?.online,
    "the machine online",
  );
  const all = await system.applyAll();
  expect(await system.change("/api/config/apply", all)).toMatchObject({
    status: "succeeded",
  });
  await system.until(
    ({ vms }) => vms.find(({ id }) => id === vmId)?.state === "running",
    "the VM running",
  );
}, 30_000);
afterAll(() => system.stop());

const inGit = () => system.github.file(`${machineId}/machine.toml`);
const machineOf = async () => {
  const found = read(await inGit());
  if ("mistake" in found) throw new Error(found.mistake);
  return found.machine;
};
const vmIn = (vms: Vm[]): Vm | undefined => vms.find(({ id }) => id === vmId);
const vmItem = ({ backups }: DenState) =>
  backups?.[0]?.items.find(({ id }) => id === "vm:dev");
const selection = () =>
  system.get<SelectionOptions>(`/api/backups/selection?machine=${machineId}`);
const planOf = (id = vmId) =>
  system.get<VmRecovery>(`/api/backups/vm-copies?id=${encodeURIComponent(id)}`);
const stepsOf = ({ steps }: Operation) => steps.map(({ title }) => title);

async function instanceOf(name: string) {
  const socket = join(system.agentFolder, "pretend/incus.sock");
  const response = await fetch(`http://localhost/1.0/instances/${name}`, {
    unix: socket,
  } as RequestInit);
  expect(response.status).toBe(200);
  const body = (await response.json()) as {
    metadata: {
      status: string;
      devices: Record<string, { source?: string }>;
    };
  };
  return body.metadata;
}

async function copyVm(name = "dev") {
  writeFileSync(join(system.agentFolder, "copy-vm"), name);
  await system.until((state) => {
    const item = vmItem(state);
    return item?.copies[0]?.at && item;
  }, "the VM copy");
}

test("a folder and a VM are chosen for backup from the selection page", async () => {
  const options = await selection();
  expect(options.targets).toEqual(["Vault"]);
  expect(options.pools).toEqual(["tank", "vault"]);
  expect(options.folders).toContain("/mnt/tank/photos");
  expect(options.vmDisks).toEqual([{ name: "dev", disk: originalDisk }]);
  expect(options.selected).toEqual({ folders: [], vms: [] });

  const done = await system.change("/api/backups/selection", {
    machine: machineId,
    revision: options.revision,
    folders: [{ path: "/mnt/tank/photos", to: ["Vault"] }],
    vms: [{ name: "dev", pool: "vault" }],
  });
  expect(done).toMatchObject({
    status: "succeeded",
    action: "change-backup-selection",
    title: "Change what Home server backs up",
    target: {
      kind: "backup",
      id: `${machineId}/settings/selection`,
      name: "Home server",
    },
  });

  const machine = await machineOf();
  expect(machine.backup?.folders).toEqual([
    { path: "/mnt/tank/photos", to: ["Vault"] },
  ]);
  expect(machine.backup?.vms).toEqual([
    {
      name: "dev",
      to: originalBackup,
      schedule: "0 4 * * *",
      keep: 7,
    },
  ]);
  const after = await selection();
  expect(after.selected).toEqual({
    folders: [{ path: "/mnt/tank/photos", to: ["Vault"] }],
    vms: [
      {
        name: "dev",
        to: originalBackup,
        schedule: "0 4 * * *",
        keep: 7,
      },
    ],
  });

  await system.until((state) => vmItem(state), "the VM in backups");
  await copyVm();
  const item = vmItem(await system.read())!;
  firstGoodAt = item.copies[0]!.at!;
  expect(firstGoodAt).toBeString();
  const plan = await planOf();
  expect(plan).toMatchObject({
    name: "dev",
    machine: "Home server",
    disk: originalDisk,
    hasDisk: true,
    to: originalBackup,
    next: {
      disk: "tank/vms/dev-restored",
      to: "vault/vms-restored",
    },
  });
  expect(plan.previous).toBeUndefined();
  expect(plan.problem).toBeUndefined();
  expect(plan.copies).toHaveLength(1);
  originalCopy = plan.copies[0]!;
  expect(originalCopy).toMatchObject({
    name: expect.stringMatching(/^snakeden-copy-\d{8}T\d{6}Z$/),
    guid: expect.stringMatching(/^\d+$/),
    at: expect.any(String),
  });
}, 30_000);

test("a restored disk switches the running VM, keeps the original, and rolls back", async () => {
  const plan = await planOf();
  const restoredDisk = plan.next!.disk;
  const restoredBackup = plan.next!.to;
  const done = await system.change("/api/backups/vm-copies", {
    id: vmId,
    action: "restore",
    revision: plan.revision,
    snapshot: plan.copies[0]!.name,
    guid: plan.copies[0]!.guid,
    to: restoredBackup,
    disk: restoredDisk,
  });
  expect(done).toMatchObject({
    status: "succeeded",
    action: "restore-vm",
    title: `Restore dev to ${restoredDisk}`,
    vmCopyAt: plan.copies[0]!.at,
    target: { kind: "vm", id: vmId, name: "dev" },
  });
  expect(stepsOf(done)).toEqual([
    `Restoring dev to ${restoredDisk}`,
    `Checking ${restoredDisk} before switching disks`,
    "Saving it in Git",
    "Waiting until Home server has it",
    "Change the VM dev",
  ]);

  const machine = await machineOf();
  expect(machine.vms).toMatchObject([
    {
      name: "dev",
      disk: restoredDisk,
      previousDisk: originalDisk,
      previousBackup: originalBackup,
      cpus: 2,
      memory: 2048,
      mac: "02:00:00:12:34:56",
    },
  ]);
  expect(machine.backup?.vms).toEqual([
    {
      name: "dev",
      to: restoredBackup,
      schedule: "0 4 * * *",
      keep: 7,
    },
  ]);
  await system.until(
    ({ vms }) =>
      vmIn(vms)?.disk === restoredDisk && vmIn(vms)?.state === "running",
    "the VM running on the restored disk",
  );
  const instance = await instanceOf("dev");
  expect(instance.status).toBe("Running");
  expect(instance.devices.disk?.source).toBe(`/dev/zvol/${restoredDisk}`);
  expect(
    existsSync(join(system.agentFolder, `pretend/dev/zvol/${originalDisk}`)),
  ).toBe(true);
  expect(
    existsSync(join(system.agentFolder, `pretend/dev/zvol/${restoredDisk}`)),
  ).toBe(true);

  // The backup state of the original disk doesn't carry over to the restored one.
  await system.until((state) => {
    const item = vmItem(state);
    return item && item.copies[0]?.at === undefined;
  }, "the new disk without the old backup state");
  const restoredPlan = await planOf();
  expect(restoredPlan).toMatchObject({
    disk: restoredDisk,
    hasDisk: true,
    to: restoredBackup,
    previous: { disk: originalDisk, available: true },
  });
  expect(restoredPlan.copies).toEqual([]);
  expect(restoredPlan.previous).toBeDefined();

  await Bun.sleep(10);
  writeFileSync(join(system.agentFolder, "copy-vm"), "dev");
  await system.until((state) => {
    const item = vmItem(state);
    return item?.copies[0]?.at && item;
  }, "a copy of the restored disk");
  const newGoodAt = vmItem(await system.read())!.copies[0]!.at!;
  expect(newGoodAt).not.toBe(firstGoodAt);
  const copiedPlan = await planOf();
  expect(copiedPlan.copies).toHaveLength(1);
  expect(copiedPlan.disk).toBe(restoredDisk);

  const rollbackPlan = await planOf();
  const rolled = await system.change("/api/backups/vm-copies", {
    id: vmId,
    action: "rollback",
    revision: rollbackPlan.revision,
    disk: originalDisk,
  });
  expect(rolled).toMatchObject({
    status: "succeeded",
    action: "rollback-vm",
    title: `Switch dev back to ${originalDisk}`,
    target: { kind: "vm", id: vmId, name: "dev" },
  });
  const after = await machineOf();
  expect(after.vms[0]).toMatchObject({ name: "dev", disk: originalDisk });
  expect(after.vms[0]).not.toHaveProperty("previousDisk");
  expect(after.vms[0]).not.toHaveProperty("previousBackup");
  expect(after.backup?.vms).toEqual([
    {
      name: "dev",
      to: originalBackup,
      schedule: "0 4 * * *",
      keep: 7,
    },
  ]);
  await system.until(
    ({ vms }) =>
      vmIn(vms)?.disk === originalDisk && vmIn(vms)?.state === "running",
    "the VM running on the original disk",
  );
  const back = await instanceOf("dev");
  expect(back.status).toBe("Running");
  expect(back.devices.disk?.source).toBe(`/dev/zvol/${originalDisk}`);
  expect(
    existsSync(join(system.agentFolder, `pretend/dev/zvol/${restoredDisk}`)),
  ).toBe(true);
  await system.until((state) => {
    const item = vmItem(state);
    return item?.copies[0]?.at === firstGoodAt;
  }, "the original backup state after rollback");
  const backPlan = await planOf();
  expect(backPlan).toMatchObject({
    disk: originalDisk,
    hasDisk: true,
    to: originalBackup,
    next: {
      disk: "tank/vms/dev-restored-2",
      to: "vault/vms-restored-2",
    },
  });
  expect(backPlan.previous).toBeUndefined();
  expect(backPlan.copies).toEqual([originalCopy]);
}, 40_000);

test("a stopped VM is restored and rolled back without starting", async () => {
  const stopped = await system.change("/api/vms/action", {
    id: vmId,
    action: "stop",
  });
  expect(stopped).toMatchObject({ status: "succeeded" });
  await system.until(
    ({ vms }) => vmIn(vms)?.state === "stopped",
    "the VM stopped",
  );
  expect((await instanceOf("dev")).status).toBe("Stopped");

  const plan = await planOf();
  const restoredDisk = plan.next!.disk;
  expect(restoredDisk).toBe("tank/vms/dev-restored-2");
  const restored = await system.change("/api/backups/vm-copies", {
    id: vmId,
    action: "restore",
    revision: plan.revision,
    snapshot: plan.copies[0]!.name,
    guid: plan.copies[0]!.guid,
    to: plan.next!.to,
    disk: restoredDisk,
  });
  expect(restored).toMatchObject({
    status: "succeeded",
    action: "restore-vm",
    title: `Restore dev to ${restoredDisk}`,
  });
  const machine = await machineOf();
  expect(machine.vms[0]).toMatchObject({
    name: "dev",
    disk: restoredDisk,
    previousDisk: originalDisk,
    previousBackup: originalBackup,
  });
  expect(machine.backup?.vms[0]).toMatchObject({
    name: "dev",
    to: plan.next!.to,
  });
  await system.until(
    ({ vms }) =>
      vmIn(vms)?.disk === restoredDisk && vmIn(vms)?.state === "stopped",
    "the VM stopped on the restored disk",
  );
  const instance = await instanceOf("dev");
  expect(instance.status).toBe("Stopped");
  expect(instance.devices.disk?.source).toBe(`/dev/zvol/${restoredDisk}`);

  const next = await planOf();
  expect(next).toMatchObject({
    disk: restoredDisk,
    to: plan.next!.to,
    previous: { disk: originalDisk, available: true },
  });
  const rollback = await system.change("/api/backups/vm-copies", {
    id: vmId,
    action: "rollback",
    revision: next.revision,
    disk: originalDisk,
  });
  expect(rollback).toMatchObject({ status: "succeeded" });
  await system.until(
    ({ vms }) =>
      vmIn(vms)?.disk === originalDisk && vmIn(vms)?.state === "stopped",
    "the VM stopped on the original disk",
  );
  const back = await instanceOf("dev");
  expect(back.status).toBe("Stopped");
  expect(back.devices.disk?.source).toBe(`/dev/zvol/${originalDisk}`);
  const after = await machineOf();
  expect(after.vms[0]).toMatchObject({ name: "dev", disk: originalDisk });
  expect(after.vms[0]).not.toHaveProperty("previousDisk");
  expect(after.vms[0]).not.toHaveProperty("previousBackup");
  expect(after.backup?.vms).toEqual([
    {
      name: "dev",
      to: originalBackup,
      schedule: "0 4 * * *",
      keep: 7,
    },
  ]);
  await system.until((state) => {
    const item = vmItem(state);
    return item?.copies[0]?.at === firstGoodAt;
  }, "the original backup state after the second rollback");
}, 40_000);
