import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { writeSafely } from "../store.ts";
import { Incus, IncusError } from "./incus.ts";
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

test("also while the VM is off, a lost disk waits for a person", async () => {
  machine.toml = machine.toml.replace(
    'mac = "',
    'from = "tank/old@move"\nmac = "',
  );
  machine.snapshots.set("tank/old@move", {});
  const settings = machine.settings();
  await apply(settings);
  await settings.controlVm("dev", "stop");
  // For example because somebody has given it another name.
  machine.datasets.delete("tank/vms/dev");
  expect(await settings.repair()).toEqual({ done: [], failed: [] });
  expect(machine.datasets.has("tank/vms/dev")).toBe(false);
  const [change] = (await settings.look()).changes;
  expect(change?.title).toBe("Change the VM dev");
  expect(change?.details).toContain("Its disk is made from tank/old@move.");
});

test("a new disk hides no folder", async () => {
  machine.toml = machine.toml
    .replace("tank/vms/dev", "tank/machines/linux/dev")
    .replace('mac = "', 'from = "tank/old@move"\nmac = "');
  machine.snapshots.set("tank/old@move", {});
  expect((await apply()).failed).toEqual([]);
  // ZFS would mount these over the folders with the same name.
  for (const name of ["tank/machines", "tank/machines/linux"]) {
    expect(machine.datasets.get(name)).toEqual({
      ...{ canMount: "off", isMounted: false },
    });
  }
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
    "SnakeDen hasn't made that one",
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

async function rebootWithLockedDisk() {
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
}

test("VMs with an encrypted disk start once it is unlocked", async () => {
  await rebootWithLockedDisk();
  expect((await machine.settings().recover()).failed).toEqual([]);
  expect(dev().status).toBe("Running");
});

test("recovery accepts a VM that Incus started while its disk was unlocking", async () => {
  await rebootWithLockedDisk();
  using change = spyOn(Incus.prototype, "change").mockImplementation(
    async () => {
      dev().status = "Running";
      throw new IncusError("The instance is already running", 400);
    },
  );
  expect((await machine.settings().recover()).failed).toEqual([]);
  expect(change).toHaveBeenCalledTimes(1);
  expect(dev().status).toBe("Running");
});

test("already running isn't accepted when the VM is still stopped", async () => {
  const settings = machine.settings();
  await apply(settings);
  await settings.controlVm("dev", "stop");
  using change = spyOn(Incus.prototype, "change").mockImplementation(
    async () => {
      throw new IncusError("The instance is already running", 400);
    },
  );
  await expect(settings.controlVm("dev", "start")).rejects.toThrow(
    "Couldn't start the VM dev. Incus says: The instance is already running",
  );
  expect(change).toHaveBeenCalledTimes(1);
  expect(dev().status).toBe("Stopped");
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

const second = vm
  .replace("dev", "web")
  .replace("vms/dev", "vms/web")
  .replace("56", "57");

test("a VM with a new name takes over the disk when the old one is off", async () => {
  await apply();
  machine.toml = machine.toml.replace('name = "dev"', 'name = "devbox"');
  const settings = machine.settings();
  const { changes } = await settings.look();
  expect(changes.map(({ title }) => title)).toEqual([
    "Turn off the VM dev",
    "Add the VM devbox",
  ]);
  expect((await apply(settings)).failed).toEqual([]);
  expect(machine.instances.get("devbox")?.status).toBe("Running");
  expect(dev().status).toBe("Stopped");
  expect(Object.keys(dev().devices)).toEqual(["root"]);
  expect((await settings.look()).changes).toEqual([]);
});

test("the new name waits while the old one still runs", async () => {
  await apply();
  machine.refusesToStop = true;
  machine.toml = machine.toml.replace('name = "dev"', 'name = "devbox"');
  expect((await apply()).failed).toHaveLength(2);
  expect(dev().status).toBe("Running");
  expect(machine.instances.get("devbox")?.status).not.toBe("Running");
});

test("a VM that is gone from the file is still looked for when it didn't stop", async () => {
  await apply();
  machine.refusesToStop = true;
  machine.toml = 'pools = ["tank"]\n';
  expect((await apply()).failed).toHaveLength(1);
  machine.refusesToStop = false;
  expect((await apply()).done).toContain("Turn off the VM dev");
  expect(dev().status).toBe("Stopped");
});

test("two VMs exchange their disks while both are off", async () => {
  machine.addPool("tank", {
    "tank/vms/dev": { type: "volume" },
    "tank/vms/web": { type: "volume" },
  });
  machine.toml += second;
  expect((await apply()).failed).toEqual([]);
  machine.toml = machine.toml
    .replace("vms/dev", "vms/x")
    .replace("vms/web", "vms/dev")
    .replace("vms/x", "vms/web");
  const settings = machine.settings();
  const { changes } = await settings.look();
  expect(changes).toHaveLength(1);
  expect(changes[0]).toMatchObject({
    title: "Change the VMs dev and web",
    warning: "dev and web shut down and start again.",
  });
  expect((await apply(settings)).failed).toEqual([]);
  expect(dev().devices.disk?.source).toBe("/dev/zvol/tank/vms/web");
  expect([...machine.instances.values()].map(({ status }) => status)).toEqual([
    "Running",
    "Running",
  ]);
});

const foreign = (devices: Record<string, Record<string, string>>) =>
  machine.instances.set("mine", {
    ...{ name: "mine", type: "virtual-machine", status: "Running" },
    ...{ profiles: [], config: {}, devices },
  });

test("a VM never starts while one of a person has its disk", async () => {
  foreign({ root: { type: "disk", source: "/dev/zvol/tank/vms/dev" } });
  const settings = machine.settings();
  expect((await settings.look()).problems[0]?.text).toContain(
    "The VM mine, which SnakeDen hasn't made, has the same disk as dev.",
  );
  const { failed } = await apply(settings);
  expect(failed[0]?.problem).toBe(
    "dev can't start while mine runs, because they have the same disk. Shut down mine first.",
  );
  expect(dev().status).toBe("Stopped");
  await expect(settings.controlVm("dev", "start")).rejects.toThrow("same disk");
  machine.instances.get("mine")!.status = "Stopped";
  await settings.tend();
  expect(dev().status).toBe("Running");
});

test("a VM of a person with the same address is named", async () => {
  foreign({ lan: { type: "nic", hwaddr: "02:00:00:12:34:56" } });
  const { changes, problems } = await machine.settings().look();
  expect(changes.map(({ topic }) => topic)).not.toContain("vms");
  expect(problems[0]?.text).toBe(
    "The VM dev has the MAC address 02:00:00:12:34:56, which mine has too. SnakeDen hasn't made that one. Delete it in Incus, or give one of them another address.",
  );
});

test("a VM that shuts down too late for a restart still starts again", async () => {
  const settings = machine.settings();
  await apply(settings);
  machine.refusesToStop = true;
  await expect(settings.controlVm("dev", "restart")).rejects.toThrow(
    "didn't shut down",
  );
  await settings.tend();
  dev().status = "Stopped";
  await settings.tend();
  expect(dev().status).toBe("Running");

  // But not when somebody has stopped it since.
  await settings.controlVm("dev", "restart").catch(() => {});
  machine.refusesToStop = false;
  await settings.controlVm("dev", "stop");
  await settings.tend();
  expect(dev().status).toBe("Stopped");
});
