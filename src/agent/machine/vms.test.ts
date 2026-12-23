import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { writeSafely } from "../store.ts";
import { keyPath } from "./pools.ts";
import { TestMachine } from "./test-machine.ts";

let machine: TestMachine;
const vm = `
[[vm]]
name = "dev"
cpus = 4
memory = "16GiB"
disk = "tank/vms/dev"
mac = "02:00:00:12:34:56"
`;
beforeEach(() => {
  machine = new TestMachine();
  machine.addPool("tank", { "tank/vms/dev": { type: "volume" } });
  machine.toml = `pools = ["tank"]\n${vm}\n[network]\naddress = "192.0.2.10/24"\ngateway = "192.0.2.1"\ndns = []\nbridge = "br0"\n`;
});
afterEach(() => machine.remove());

const apply = async (settings = machine.settings()) =>
  await settings.apply((await settings.look()).id);
const dev = () => machine.instances.get("dev")!;

test("a VM gets the disk that is there, and only an empty one from Incus", async () => {
  expect((await apply()).failed).toEqual([]);
  expect(dev()).toEqual({
    name: "dev",
    type: "virtual-machine",
    status: "Running",
    profiles: [],
    config: {
      "user.snakeden": "yes",
      "limits.cpu": "4",
      "limits.memory": "16384MiB",
      "security.secureboot": "false",
      "boot.autostart": "true",
      "boot.host_shutdown_timeout": "120",
    },
    devices: {
      root: { type: "disk", path: "/", pool: "default", size: "16MiB" },
      disk: {
        type: "disk",
        source: "/dev/zvol/tank/vms/dev",
        "io.cache": "none",
        "boot.priority": "10",
      },
      lan: {
        type: "nic",
        nictype: "bridged",
        parent: "br0",
        hwaddr: "02:00:00:12:34:56",
      },
    },
  });
});

test("a change restarts it cleanly, and keeps what a person has added", async () => {
  await apply();
  dev().config["volatile.uuid"] = "1";
  dev().devices.stick = { type: "usb", vendorid: "1234" };
  machine.toml = machine.toml.replace("16GiB", "8GiB");
  const settings = machine.settings();
  const { changes } = await settings.look();
  expect(changes[0]).toMatchObject({
    title: "Change the VM dev",
    warning: "dev shuts down and starts again.",
  });
  machine.incusChanges = [];
  expect((await apply(settings)).failed).toEqual([]);
  expect(machine.incusChanges).toEqual([
    "instances/dev/state stop",
    "instances/dev",
    "instances/dev/state start",
  ]);
  expect(dev().config["limits.memory"]).toBe("8192MiB");
  expect(dev().config["volatile.uuid"]).toBe("1");
  expect(dev().devices.stick).toBeDefined();
});

test("one that doesn't shut down isn't cut off", async () => {
  await apply();
  machine.refusesToStop = true;
  machine.toml = machine.toml.replace("16GiB", "8GiB");
  const { failed } = await apply();
  expect(failed[0]?.problem).toBe(
    "The VM dev didn't shut down, so it stays as it is. Incus says: context deadline exceeded",
  );
  expect(dev()).toMatchObject({
    status: "Running",
    config: { "limits.memory": "16384MiB" },
  });
});

test("whether it starts by itself changes while it runs", async () => {
  await apply();
  machine.toml = machine.toml.replace(
    "[network]",
    "autostart = false\n[network]",
  );
  machine.incusChanges = [];
  expect((await apply()).failed).toEqual([]);
  expect(machine.incusChanges).toEqual(["instances/dev"]);
});

test("a change that was agreed to isn't repeated by itself when it stops the VM", async () => {
  await apply();
  dev().config["limits.cpu"] = "2";
  const settings = machine.settings();
  expect(await settings.repair()).toEqual({ done: [], failed: [] });
  expect((await settings.look()).changes).toHaveLength(1);
});

test("a disk that was lost isn't replaced by an old one without a person", async () => {
  machine.toml = machine.toml.replace(
    'mac = "',
    'from = "tank/old@move"\nmac = "',
  );
  machine.snapshots.set("tank/old@move", {});
  await apply();
  machine.datasets.delete("tank/vms/dev");
  machine.instances.clear();
  const settings = machine.settings();
  expect(await settings.repair()).toEqual({ done: [], failed: [] });
  expect(machine.datasets.has("tank/vms/dev")).toBe(false);
  expect((await settings.look()).changes[0]?.title).toBe("Add the VM dev");
});

test("a VM that a person has made is left alone", async () => {
  machine.instances.set("dev", {
    name: "dev",
    type: "virtual-machine",
    status: "Running",
    profiles: ["default"],
    config: {},
    devices: {},
  });
  const settings = machine.settings();
  expect((await settings.look()).problems[0]?.text).toContain(
    "that SnakeDen hasn't made",
  );
  await apply(settings);
  await expect(settings.controlVm("dev", "stop")).rejects.toThrow(
    "hasn't made",
  );
  expect(dev().status).toBe("Running");
});

test("it can be started and stopped", async () => {
  const settings = machine.settings();
  await apply(settings);
  await settings.controlVm("dev", "stop");
  expect((await settings.state()).vms[0]?.state).toBe("stopped");
  // Somebody has stopped it, so it stays so.
  expect((await settings.look()).changes).toEqual([]);
  await settings.controlVm("dev", "restart");
  await settings.controlVm("dev", "start");
  expect((await settings.state()).vms[0]?.state).toBe("running");
});

test("without its disk, a VM isn't made", async () => {
  machine.datasets.delete("tank/vms/dev");
  const problem = async () =>
    (await machine.settings().look()).problems.map(({ text }) => text);
  expect(await problem()).toEqual([
    "The VM dev can't start. Its disk tank/vms/dev doesn't exist.",
  ]);
  machine.toml = machine.toml.replace(
    'mac = "',
    'from = "tank/old@move"\nmac = "',
  );
  expect((await problem())[0]).toContain('Take it with "zfs snapshot tank/old');
  machine.snapshots.set("tank/old@move", {});
  const { changes } = await machine.settings().look();
  expect(changes.at(-1)?.details).toContain(
    "Its disk is made from tank/old@move.",
  );
});

test("VMs with an encrypted disk start once it is unlocked", async () => {
  const settings = machine.settings();
  await apply(settings);
  machine.addPool("tank", {
    "tank/vms": { keyOf: "tank/vms" },
    "tank/vms/dev": { type: "volume", keyOf: "tank/vms" },
  });
  writeSafely(keyPath("tank/vms", machine.paths), "0".repeat(64));
  machine.reboot();
  // Incus couldn't start it, because the disk was locked.
  dev().status = "Stopped";
  expect((await machine.settings().recover()).failed).toEqual([]);
  expect(dev().status).toBe("Running");
});

test("says so when Incus doesn't answer", async () => {
  using log = spyOn(console, "error").mockImplementation(() => {});
  const paths = { ...machine.paths, incus: "/nowhere.sock" };
  const settings = machine.settings({ paths });
  const { problems } = await settings.look();
  expect(problems.map(({ text }) => text)).toEqual([
    "Incus, which runs the VMs, doesn't answer on this machine.",
  ]);
  expect(log).toHaveBeenCalled();
});
