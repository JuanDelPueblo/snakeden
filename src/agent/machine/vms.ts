import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Machine } from "../../config/machine.ts";
import type { Run } from "../run.ts";
import type { Step } from "../system.ts";
import { type Dataset, readDatasets } from "./datasets.ts";
import type { Paths } from "./files.ts";
import { Incus, IncusError, type Instance } from "./incus.ts";
import type { Memory } from "./memory.ts";
import { ask, must } from "./programs.ts";
import {
  type Findings,
  MachineProblem,
  type Planned,
  type VmState,
} from "./types.ts";

type Vm = Machine["vms"][number];

/** How long a VM gets to shut down. It's never cut off. */
const shutdownSeconds = 120;
const startMs = 3 * 60_000;
/** Incus wants a disk of its own for each VM. This one stays empty, and the real one is started from. */
const pool = "default";
const ownDisk = "16MiB";
/** Tells the VMs of machine.toml from those that a person has made. */
const mark = "user.snakeden";

/** The folder of a disk that is a file on a pool. */
export const diskFolders = (vms: Vm[]) =>
  vms.flatMap(({ disk }) => (disk.startsWith("/mnt/") ? [dirname(disk)] : []));
const pathOf = ({ disk }: Pick<Vm, "disk">) =>
  disk.startsWith("/") ? disk : `/dev/zvol/${disk}`;
/** Where that is on this machine, which is somewhere else in a test. */
const placeOf = (vm: Vm, { dev }: Paths) =>
  vm.disk.startsWith("/") ? vm.disk : join(dev, "zvol", vm.disk);

const instancePath = (name: string) => `/1.0/instances/${name}`;

function wantedInstance(vm: Vm, bridge: string) {
  const { cpus, memory, mac, autostart } = vm;
  return {
    config: {
      [mark]: "yes",
      "limits.cpu": String(cpus),
      "limits.memory": `${memory}MiB`,
      // Most systems start with it, but a disk that comes from elsewhere may hold any of them.
      "security.secureboot": "false",
      "boot.autostart": String(autostart),
      "boot.host_shutdown_timeout": String(shutdownSeconds),
    } as Record<string, string>,
    devices: {
      root: { type: "disk", path: "/", pool, size: ownDisk },
      disk: {
        type: "disk",
        source: pathOf(vm),
        "boot.priority": "10",
        // For a volume, Incus otherwise ignores it when the VM wants its files to be safe on the disk.
        ...(!vm.disk.startsWith("/") && { "io.cache": "none" }),
      },
      lan: { type: "nic", nictype: "bridged", parent: bridge, hwaddr: mac },
    } as Record<string, Record<string, string>>,
  };
}
type Wanted = ReturnType<typeof wantedInstance>;

const isSame = (a: Record<string, string>, b: Record<string, string> = {}) =>
  Bun.deepEquals(a, b);

/** The settings of Incus that differ, by their names there. */
const differences = (now: Instance, { config, devices }: Wanted) => [
  ...Object.keys(config).filter((key) => now.config[key] !== config[key]),
  ...Object.keys(devices).filter(
    (key) => !isSame(devices[key]!, now.devices[key]),
  ),
];

export async function lookAtVms(
  machine: Pick<Machine, "vms" | "network">,
  /** VMs that somebody has agreed to before. Without any, Incus isn't woken up. */
  agreed: Vm[],
  datasets: Dataset[],
  /** Folders that can't be used now. */
  broken: ReadonlyMap<string, string>,
  run: Run,
  memory: Memory,
  paths: Paths,
): Promise<Findings> {
  const found: Findings = { changes: [], problems: [] };
  const { vms, network } = machine;
  if (vms.length === 0 && agreed.length === 0) return found;
  const incus = new Incus(paths.incus);
  const instances =
    (await incus.find<Instance[]>("/1.0/instances?recursion=1")) ?? [];

  for (const vm of vms) {
    const wanted = wantedInstance(vm, network?.bridge ?? "br0");
    const now = instances.find(({ name }) => name === vm.name);
    if (now && now.config[mark] !== "yes") {
      found.problems.push(
        `There already is a VM named ${vm.name} on this machine that SnakeDen hasn't made. Rename one of them.`,
      );
      continue;
    }
    const { clone, problem } = await lookAtDisk(vm, datasets, broken, run);
    if (problem) {
      found.problems.push(`The VM ${vm.name} can't start. ${problem}`);
      continue;
    }
    if (!now) {
      found.changes.push(addVm(vm, wanted, clone, incus, run, memory, paths));
      continue;
    }
    const different = differences(now, wanted);
    if (different.length === 0) continue;
    // Whether it starts by itself matters only at the next start.
    const isLive = different.every((key) => key.startsWith("boot."));
    const isInterrupted = !isLive && now.status !== "Stopped";
    found.changes.push({
      title: `Change the VM ${vm.name}`,
      details: describe(vm),
      ...(isInterrupted && {
        warning: `${vm.name} shuts down and starts again.`,
        needsPerson: true as const,
      }),
      exact: wanted,
      make: () =>
        changeVm(vm, wanted, isLive, clone, incus, run, memory, paths),
    });
  }

  for (const { name, config, status } of instances) {
    if (config[mark] !== "yes" || vms.some((vm) => vm.name === name)) continue;
    if (status === "Stopped" && config["boot.autostart"] !== "true") continue;
    found.changes.push({
      title: `Turn off the VM ${name}`,
      details: ["machine.toml doesn't have it any more. Its disk stays."],
      warning: `${name} shuts down.`,
      needsPerson: true,
      make: async () => {
        await stop(name, incus);
        await update(name, { config: { "boot.autostart": "false" } }, incus);
      },
    });
  }
  return found;
}

const describe = ({ cpus, memory, disk, autostart }: Vm) => [
  `${cpus} ${cpus === 1 ? "processor" : "processors"} and ${
    memory % 1024 === 0 ? `${memory / 1024} GiB` : `${memory} MiB`
  } of memory`,
  `The disk is ${disk}.`,
  autostart
    ? "It starts together with the machine."
    : "It doesn't start by itself.",
];

// The disk

type Clone = { from: string; to: string };

async function lookAtDisk(
  { name, disk, from }: Vm,
  datasets: Dataset[],
  broken: ReadonlyMap<string, string>,
  run: Run,
): Promise<{ clone?: Clone; problem?: string }> {
  if (disk.startsWith("/")) {
    const problem = broken.get(dirname(disk));
    return problem ? { problem } : {};
  }
  const volume = datasets.find((dataset) => dataset.name === disk);
  if (volume?.isLocked) return { problem: `Its disk ${disk} is locked.` };
  if (volume) {
    return volume.isVolume
      ? {}
      : {
          problem: `${disk} is a dataset with files, and a VM needs a volume.`,
        };
  }
  const poolName = disk.split("/")[0]!;
  if (!datasets.some((dataset) => dataset.name === poolName)) {
    return { problem: `The pool ${poolName} isn't open.` };
  }
  if (!from) return { problem: `Its disk ${disk} doesn't exist.` };
  const command = ["zfs", "list", "-H", "-o", "name", "-t", "snapshot", from];
  return (await ask(run, command))
    ? { clone: { from, to: disk } }
    : {
        problem: `The snapshot ${from} for its disk doesn't exist. Take it with "zfs snapshot ${from}" after the old ${name} is shut down.`,
      };
}

/** The volume that it comes from isn't touched, so the VM can go back to where it was. */
async function makeDisk(vm: Vm, clone: Clone, run: Run, paths: Paths) {
  const { from, to } = clone;
  const isThere = (await readDatasets(run)).some(({ name }) => name === to);
  if (!isThere) {
    await must(
      run,
      ["zfs", "clone", "-p", from, to],
      `Couldn't make the disk ${to}.`,
    );
  }
  // udev makes the link to it a moment later.
  for (let waited = 0; !existsSync(placeOf(vm, paths)); waited += 200) {
    if (waited > 30_000) {
      throw new MachineProblem(`The disk ${to} was made, but doesn't appear.`);
    }
    await sleep(200);
  }
}

// Changing

function addVm(
  vm: Vm,
  { config, devices }: Wanted,
  clone: Clone | undefined,
  incus: Incus,
  run: Run,
  memory: Memory,
  paths: Paths,
): Planned {
  const { name } = vm;
  const source = clone ? [`Its disk is made from ${clone.from}.`] : [];
  return {
    title: `Add the VM ${name}`,
    details: [...describe(vm), ...source],
    exact: { config, devices, clone },
    // When its disk is gone, a new clone would be an old state of it.
    needsPerson: true,
    make: async (step) => {
      if (clone) await makeDisk(vm, clone, run, paths);
      const sentence = `Couldn't add the VM ${name}.`;
      if (!(await incus.find(`/1.0/storage-pools/${pool}`))) {
        const body = { name: pool, driver: "dir" };
        await attempt(sentence, () =>
          incus.change("POST", "/1.0/storage-pools", body),
        );
      }
      const add = () =>
        attempt(sentence, () =>
          incus.change("POST", "/1.0/instances", {
            name,
            type: "virtual-machine",
            source: { type: "none" },
            profiles: [],
            config,
            devices,
          }),
        );
      if (!vm.autostart) return await add();
      await andStart(name, incus, memory, async () => {
        await add();
        step(`Starting ${name}`);
      });
    },
  };
}

/** Starts a VM after some work on it, also when the work failed or the agent was killed in between. */
async function andStart(
  name: string,
  incus: Incus,
  memory: Memory,
  work: () => Promise<void>,
): Promise<void> {
  const others = () =>
    memory.read().vmsToStart.filter((waiting) => waiting !== name);
  memory.update({ vmsToStart: [...others(), name] });
  try {
    await work();
  } finally {
    // It isn't there when it couldn't be added, and it still runs when it didn't shut down.
    if (await incus.find(instancePath(name))) await start(name, incus);
    memory.update({ vmsToStart: others() });
  }
}

async function changeVm(
  vm: Vm,
  wanted: Wanted,
  isLive: boolean,
  clone: Clone | undefined,
  incus: Incus,
  run: Run,
  memory: Memory,
  paths: Paths,
): Promise<void> {
  const { name } = vm;
  if (clone) await makeDisk(vm, clone, run, paths);
  const now = await incus.find<Instance>(instancePath(name));
  if (isLive || now?.status === "Stopped") {
    return await update(name, wanted, incus);
  }
  await andStart(name, incus, memory, async () => {
    await stop(name, incus);
    await update(name, wanted, incus);
  });
}

/** Changes only the settings that are named, and leaves what a person has added. */
async function update(
  name: string,
  { config = {}, devices = {} }: Partial<Wanted>,
  incus: Incus,
): Promise<void> {
  const now = await incus.find<Instance>(instancePath(name));
  if (!now) throw new MachineProblem(`The VM ${name} is gone.`);
  const { architecture, description, ephemeral, stateful, profiles } = now;
  await attempt(`Couldn't change the VM ${name}.`, () =>
    incus.change("PUT", instancePath(name), {
      ...{ architecture, description, ephemeral, stateful, profiles },
      config: { ...now.config, ...config },
      devices: { ...now.devices, ...devices },
    }),
  );
}

async function setState(
  name: string,
  action: "start" | "stop",
  timeoutMs: number,
  incus: Incus,
): Promise<void> {
  const now = await incus.find<Instance>(instancePath(name));
  if (!now) throw new MachineProblem(`The VM ${name} doesn't exist here.`);
  if ((now.status === "Stopped") === (action === "stop")) return;
  const timeout = Math.ceil(timeoutMs / 1000);
  await attempt(
    action === "start"
      ? `Couldn't start the VM ${name}.`
      : `The VM ${name} didn't shut down, so it stays as it is.`,
    () =>
      incus.change(
        "PUT",
        `${instancePath(name)}/state`,
        { action, timeout, force: false },
        timeoutMs + 15_000,
      ),
  );
}
const start = (name: string, incus: Incus) =>
  setState(name, "start", startMs, incus);
const stop = (name: string, incus: Incus) =>
  setState(name, "stop", shutdownSeconds * 1000, incus);

async function attempt(sentence: string, work: () => Promise<void>) {
  try {
    await work();
  } catch (error) {
    if (!(error instanceof IncusError)) throw error;
    throw new MachineProblem(
      `${sentence} Incus says: ${error.message.slice(0, 300)}`,
    );
  }
}

/** Starts VMs that a kill has left stopped, and those whose disk was locked when the machine started. */
export async function recoverVms(
  vms: Vm[],
  opened: string[],
  memory: Memory,
  paths: Paths,
): Promise<{ name: string; problem: string }[]> {
  const wasLocked = ({ disk, autostart }: Vm) =>
    autostart &&
    opened.some((root) => disk === root || disk.startsWith(`${root}/`));
  const { vmsToStart } = memory.read();
  const names = new Set([
    ...vmsToStart,
    ...vms.filter(wasLocked).map(({ name }) => name),
  ]);
  const failed: { name: string; problem: string }[] = [];
  const incus = new Incus(paths.incus);
  for (const name of names) {
    try {
      if (await incus.find(instancePath(name))) await start(name, incus);
    } catch (error) {
      if (!(error instanceof MachineProblem)) throw error;
      failed.push({ name, problem: error.message });
    }
  }
  if (vmsToStart.length > 0) memory.update({ vmsToStart: [] });
  return failed;
}

export async function controlVm(
  name: string,
  action: "start" | "stop" | "restart",
  step: Step,
  memory: Memory,
  paths: Paths,
): Promise<void> {
  const incus = new Incus(paths.incus);
  const now = await incus.find<Instance>(instancePath(name));
  if (now?.config[mark] !== "yes") {
    throw new MachineProblem(`SnakeDen hasn't made a VM named ${name} here.`);
  }
  if (action === "start") return await start(name, incus);
  if (action === "stop") return await stop(name, incus);
  await andStart(name, incus, memory, async () => {
    step(`Shutting down ${name}`);
    await stop(name, incus);
    step(`Starting ${name}`);
  });
}

export async function readVms(vms: Vm[], paths: Paths): Promise<VmState[]> {
  if (vms.length === 0) return [];
  let instances: Instance[] | undefined;
  let problem: string | undefined;
  try {
    const incus = new Incus(paths.incus);
    instances = await incus.find<Instance[]>("/1.0/instances?recursion=1");
  } catch (error) {
    if (!(error instanceof MachineProblem)) {
      console.error("Couldn't read the VMs:", error);
    }
    problem = "Incus, which runs the VMs, doesn't answer.";
  }
  return vms.map(({ name, cpus, memory }) => {
    const base = { name, cpus, memory };
    if (!instances) {
      return { ...base, state: "unknown", ...(problem && { problem }) };
    }
    const status = instances.find((one) => one.name === name)?.status;
    const states: Record<string, VmState["state"]> = {
      Running: "running",
      Ready: "running",
      Stopped: "stopped",
      Error: "failed",
    };
    return {
      ...base,
      state: status ? (states[status] ?? "unknown") : "missing",
    };
  });
}
