import { existsSync, mkdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Machine } from "../../config/machine.ts";
import type { Run } from "../run.ts";
import type { Step } from "../system.ts";
import { type Dataset, readDatasets } from "./datasets.ts";
import { writeSafely } from "../store.ts";
import type { Opened } from "../vm-console.ts";
import type { Paths } from "./files.ts";
import { Incus, IncusError, type Instance } from "./incus.ts";
import type { Memory } from "./memory.ts";
import { ask, must } from "./programs.ts";
import { seedOf } from "./seed.ts";
import { copyBack, readStates, saveState } from "./vm-states.ts";
import {
  describeWork,
  type DiskTools,
  type DiskWork,
  lookAtDisk,
  prepareDisk,
  workOnDisk,
} from "./vm-disks.ts";
import { liveState, mainAddress, networkOfVm } from "./vm-network.ts";
import {
  type Findings,
  MachineProblem,
  type Planned,
  type VmState,
  type VmNetwork,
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
/** The devices that come from machine.toml. */
const ownDevices = ["disk", "lan", "seed", "iso"];
/** How long a VM may take to do what it was asked to. Until then, it can still shut down by itself. */
const patience = 30 * 60_000;

/** The folder of a disk that is a file on a pool. */
export const diskFolders = (vms: Vm[]) =>
  vms.flatMap(({ disk, iso }) =>
    [disk, iso ?? ""].flatMap((path) =>
      path.startsWith("/mnt/") ? [dirname(path)] : [],
    ),
  );
const pathOf = ({ disk }: Pick<Vm, "disk">) =>
  disk.startsWith("/") ? disk : `/dev/zvol/${disk}`;
/** What a new system reads at its first start. It stays, because Incus won't start a VM without it. */
const seedPath = (name: string, { data }: Paths) =>
  join(data, "seeds", `${name}.img`);

const instancePath = (name: string) => `/1.0/instances/${name}`;

function wantedInstance(vm: Vm, bridge: string, paths: Paths) {
  const { cpus, memory, mac, autostart, image, iso } = vm;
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
      ...(image && {
        seed: {
          ...{ type: "disk", source: seedPath(vm.name, paths) },
          readonly: "true",
        },
      }),
      // An empty disk can't start anything, so then it's the turn of this one.
      ...(iso && {
        iso: {
          ...{ type: "disk", source: iso, readonly: "true" },
          "boot.priority": "5",
        },
      }),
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
  // Such as an ISO that has done its work.
  ...ownDevices.filter((key) => now.devices[key] && !devices[key]),
];

export async function lookAtVms(
  machine: Pick<Machine, "vms" | "network">,
  datasets: Dataset[],
  /** Folders that can't be used now. */
  broken: ReadonlyMap<string, string>,
  tools: DiskTools,
  memory: Memory,
): Promise<Findings> {
  const { run, paths } = tools;
  const found: Findings = { changes: [], problems: [] };
  const { vms, network } = machine;
  if (vms.length === 0 && !memory.read().hasVms) return found;
  const incus = new Incus(paths.incus);
  const instances =
    (await incus.find<Instance[]>("/1.0/instances?recursion=1")) ?? [];

  /** Stopped or not, Incus doesn't let two have the same address. */
  const twinOf = ({ name, mac }: Vm) =>
    instances.find(
      (one) =>
        one.name !== name &&
        one.config[mark] !== "yes" &&
        macsOf(one).includes(mac),
    );
  const added: Planned[] = [];
  const changed: Changed[] = [];
  for (const vm of vms) {
    const wanted = wantedInstance(vm, network?.bridge ?? "br0", paths);
    const now = instances.find(({ name }) => name === vm.name);
    if (now && now.config[mark] !== "yes") {
      found.problems.push(
        `Another VM on this machine is named ${vm.name}, and SnakeDen hasn't made that one. Rename one of them.`,
      );
      continue;
    }
    // Its settings can wait, and until then it must not start.
    if (now && isGoingBack(vm.name, memory)) {
      const isNow = busy.get(memory)?.has(vm.name);
      if (!isNow) found.problems.push(halfDone(vm.name));
      continue;
    }
    const twin = twinOf(vm);
    if (twin) {
      found.problems.push(
        `The VM ${vm.name} has the MAC address ${vm.mac}, which ${twin.name} has too. SnakeDen hasn't made that one. Delete it in Incus, or give one of them another address.`,
      );
      if (!now) continue;
    }
    const sharer = instances.find(
      (one) =>
        one.config[mark] !== "yes" &&
        disksOf(one, paths).some((disk) =>
          disksOf(wanted, paths).includes(disk),
        ),
    );
    if (sharer) {
      found.problems.push(
        `The VM ${sharer.name}, which SnakeDen hasn't made, has the same disk as ${vm.name}. Delete it in Incus, or never run both.`,
      );
    }
    const { work, problem } = await lookAtDisk(
      ...([vm, datasets, broken, run, paths] as const),
    );
    if (problem) {
      found.problems.push(`The VM ${vm.name} can't start. ${problem}`);
      continue;
    }
    if (!now) {
      const neighbour = network?.address.split("/")[0];
      added.push(addVm(vm, wanted, work, neighbour, incus, tools, memory));
      continue;
    }
    const different = [
      ...differences(now, wanted),
      ...(work ? ["its disk"] : []),
    ];
    if (different.length === 0) continue;
    changed.push({
      vm,
      wanted,
      work,
      // Whether it starts by itself matters only at the next start.
      isInterrupted:
        now.status !== "Stopped" &&
        !different.every((key) => key.startsWith("boot.")),
      comesBack: !now.devices.disk && vm.autostart,
      wasDisk: now.devices.disk?.source,
    });
  }

  const gone = instances.filter(
    ({ name, config, status, devices }) =>
      config[mark] === "yes" &&
      !vms.some((vm) => vm.name === name) &&
      (status !== "Stopped" ||
        config["boot.autostart"] === "true" ||
        ownDevices.some((device) => devices[device])),
  );
  found.changes.push(
    // These come first, because another VM may take over the disk and the address.
    ...gone.map(({ name }): Planned => ({
      title: `Turn off the VM ${name}`,
      details: ["machine.toml doesn't have it anymore. Its disk stays."],
      warning: `${name} shuts down.`,
      needsPerson: true,
      make: () => turnOff(name, { incus, memory, paths }),
    })),
    ...inGroups(changed).map((group): Planned => ({
      title: `Change the ${group.length > 1 ? "VMs" : "VM"} ${group
        .map(({ vm }) => vm.name)
        .join(" and ")}`,
      details: group.flatMap(({ vm, work }) =>
        group.length > 1
          ? [`${vm.name}:`, ...describe(vm), ...describeWork(work)]
          : [...describe(vm), ...describeWork(work)],
      ),
      ...(group.some(({ isInterrupted }) => isInterrupted) && {
        warning: `${group
          .map(({ vm }) => vm.name)
          .join(
            " and ",
          )} ${group.length > 1 ? "shut down and start" : "shuts down and starts"} again.`,
      }),
      // When its disk is gone, a new one would be empty or an old state of it, also while the VM is off.
      ...(group.some(({ isInterrupted, work }) => isInterrupted || work) && {
        needsPerson: true as const,
      }),
      exact: group.map(({ wanted, work }) => ({ wanted, work })),
      prepare: async (step) => {
        for (const { work } of group) await prepareDisk(work, tools, step);
      },
      make: (step) => changeVms(group, incus, tools, memory, step),
    })),
    ...added,
  );
  return found;
}

type Changed = {
  vm: Vm;
  wanted: Wanted;
  work?: DiskWork;
  /** It runs, and has to shut down for the change. */
  isInterrupted: boolean;
  /** It was turned off because machine.toml didn't have it, and now it does again. */
  comesBack: boolean;
  /** The disk that it has until then. */
  wasDisk?: string;
};

/** One for each VM, except that those who exchange disks have to be off at the same time. */
function inGroups(changed: Changed[]): Changed[][] {
  const isTakingOver = ({ vm }: Changed) =>
    changed.some(
      (other) => other.vm.name !== vm.name && other.wasDisk === pathOf(vm),
    );
  const isGiving = ({ vm, wasDisk }: Changed) =>
    changed.some(
      (other) => other.vm.name !== vm.name && pathOf(other.vm) === wasDisk,
    );
  const [together, alone] = [true, false].map((wanted) =>
    changed.filter((one) => (isTakingOver(one) || isGiving(one)) === wanted),
  );
  return [
    ...(together!.length > 0 ? [together!] : []),
    ...alone!.map((one) => [one]),
  ];
}

const macsOf = ({ config, devices }: Instance) => [
  ...Object.values(devices).map(({ hwaddr }) => hwaddr?.toLowerCase()),
  // What Incus has made up for a card without one.
  ...Object.entries(config)
    .filter(([key]) => /^volatile\..*\.hwaddr$/.test(key))
    .map(([, value]) => value.toLowerCase()),
];

const describe = ({ cpus, memory, disk, autostart }: Vm) => [
  `${cpus} ${cpus === 1 ? "thread" : "threads"} and ${
    memory % 1024 === 0 ? `${memory / 1024} GB` : `${memory} MB`
  } of memory`,
  `The disk is ${disk}.`,
  autostart
    ? "The VM starts together with the machine."
    : "The VM doesn't start by itself.",
];

// Changing

function addVm(
  vm: Vm,
  { config, devices }: Wanted,
  work: DiskWork | undefined,
  /** An address of the machine that the VM can see. */
  neighbour: string | undefined,
  incus: Incus,
  tools: DiskTools,
  memory: Memory,
): Planned {
  const { name } = vm;
  const { login, sshKeys } = vm;
  return {
    title: `Add the VM ${name}`,
    details: [...describe(vm), ...describeWork(work)],
    exact: { config, devices, work, login, sshKeys },
    // When its disk is gone, a new clone would be an old state of it.
    needsPerson: true,
    prepare: (step) => prepareDisk(work, tools, step),
    make: async (step) => {
      forgetDisk({ vm: name, disk: vm.disk }, memory);
      const isMade = work && (await workOnDisk(work, tools, step));
      try {
        await add(step);
      } catch (error) {
        // Without a VM, nobody would find its new disk.
        if (isMade && !(await incus.find(instancePath(name)))) {
          await ask(tools.run, ["zfs", "destroy", vm.disk]);
        }
        throw error;
      }
    },
  };

  async function add(step: Step): Promise<void> {
    if (vm.image) writeSeed(vm, neighbour, tools.paths);
    step(`Adding ${name}`);
    memory.update({ hasVms: true });
    const sentence = `Couldn't add the VM ${name}.`;
    if (!(await incus.find(`/1.0/storage-pools/${pool}`))) {
      const body = { name: pool, driver: "dir" };
      await attempt(sentence, () =>
        incus.change("POST", "/1.0/storage-pools", body),
      );
    }
    const create = () =>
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
    if (!vm.autostart) return await create();
    await andStart([name], { incus, memory, paths: tools.paths }, async () => {
      await create();
      step(`Starting ${name}`);
    });
  }
}

/**
 * Starts VMs after some work on them. They are remembered until they run, so that they also start after
 * a kill, or when one has shut down too late.
 */
async function andStart(
  names: string[],
  place: Place,
  work: () => Promise<void>,
): Promise<void> {
  const { incus, memory } = place;
  const at = new Date().toISOString();
  remember(names, at, memory);
  let isDone = false;
  try {
    await work();
    isDone = true;
  } finally {
    for (const name of names) {
      // It isn't there when it couldn't be added.
      const isThere = await incus.find(instancePath(name));
      if (isThere) await start(name, place);
      // One that still runs after a failure can be about to shut down.
      if (isDone || !isThere) forget(name, memory);
    }
  }
}

function remember(names: string[], at: string, memory: Memory): void {
  const others = memory
    .read()
    .vmsToStart.filter(({ name }) => !names.includes(name));
  memory.update({
    vmsToStart: [...others, ...names.map((name) => ({ name, at }))],
  });
}
function forget(name: string, memory: Memory): void {
  const { vmsToStart } = memory.read();
  if (!vmsToStart.some((one) => one.name === name)) return;
  memory.update({ vmsToStart: vmsToStart.filter((one) => one.name !== name) });
}

/** Nobody may delete this disk as the last one of a VM anymore, because one of them is in use again. */
function forgetDisk(of: { vm: string; disk: string }, memory: Memory): void {
  const { leftDisks = [] } = memory.read();
  const left = leftDisks.filter(
    ({ vm, disk }) => vm !== of.vm && disk !== of.disk,
  );
  if (left.length < leftDisks.length) memory.update({ leftDisks: left });
}

/** The VM gives its disk and its address away, and stays there without them. */
async function turnOff(name: string, place: Place): Promise<void> {
  const { incus, memory } = place;
  if (busy.get(memory)?.has(name)) {
    throw new MachineProblem(
      `${name} is going back to a snapshot right now. Try again when that's done.`,
    );
  }
  forget(name, memory);
  const { goingBack, goingBackFrom } = memory.read();
  memory.update({
    goingBack: goingBack?.filter((one) => one !== name),
    goingBackFrom: goingBackFrom?.filter((one) => one.vm !== name),
  });
  await stop(name, place);
  // Afterwards, nothing else would know which one it had. What an older VM with this name had doesn't count.
  const now = await incus.find<Instance>(instancePath(name));
  const disk = now?.devices.disk?.source?.split("/dev/zvol/")[1];
  if (disk) {
    forgetDisk({ vm: name, disk }, memory);
    const others = memory.read().leftDisks ?? [];
    memory.update({ leftDisks: [...others, { vm: name, disk }].slice(-100) });
  }
  const config = { "boot.autostart": "false" };
  await update(name, { config }, incus, ownDevices);
}

async function changeVms(
  group: Changed[],
  incus: Incus,
  tools: DiskTools,
  memory: Memory,
  step: Step,
): Promise<void> {
  for (const { vm, work } of group) {
    forgetDisk({ vm: vm.name, disk: vm.disk }, memory);
    if (work) await workOnDisk(work, tools, step);
    // The one of an older VM with this name says something else. Otherwise, its system has read it long
    // ago, but Incus wants it to be there.
    const isNew = work?.kind === "make";
    if (vm.image && (isNew || !existsSync(seedPath(vm.name, tools.paths)))) {
      writeSeed(vm, undefined, tools.paths);
    }
  }
  const changeAll = async () => {
    for (const { vm, wanted } of group) {
      const { devices } = wanted;
      const gone = ownDevices.filter((device) => !devices[device]);
      await update(vm.name, wanted, incus, gone);
    }
  };
  const names = group
    .filter(({ isInterrupted, comesBack }) => isInterrupted || comesBack)
    .map(({ vm }) => vm.name);
  if (names.length === 0) return await changeAll();
  const place = { incus, memory, paths: tools.paths };
  await andStart(names, place, async () => {
    for (const name of names) await stop(name, place);
    await changeAll();
  });
}

function writeSeed(vm: Vm, neighbour: string | undefined, paths: Paths): void {
  const path = seedPath(vm.name, paths);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeSafely(path, seedOf(vm, neighbour));
}

/** Changes only the settings that are named, and leaves what a person has added. */
async function update(
  name: string,
  { config = {}, devices = {} }: Partial<Wanted>,
  incus: Incus,
  /** Devices that go away. */
  without: string[] = [],
): Promise<void> {
  const now = await incus.find<Instance>(instancePath(name));
  if (!now) throw new MachineProblem(`The VM ${name} is gone.`);
  const { architecture, description, ephemeral, stateful, profiles } = now;
  const others = Object.fromEntries(
    Object.entries(now.devices).filter(([device]) => !without.includes(device)),
  );
  await attempt(`Couldn't change the VM ${name}.`, () =>
    incus.change("PUT", instancePath(name), {
      ...{ architecture, description, ephemeral, stateful, profiles },
      config: { ...now.config, ...config },
      devices: { ...others, ...devices },
    }),
  );
}

async function setState(
  name: string,
  action: "start" | "stop",
  timeoutMs: number,
  { incus, memory, paths }: Place,
): Promise<void> {
  const now = await incus.find<Instance>(instancePath(name));
  if (!now) throw new MachineProblem(`The VM ${name} doesn't exist here.`);
  if ((now.status === "Stopped") === (action === "stop")) return;
  if (action === "start") await checkDisks(now, incus, memory, paths);
  const timeout = Math.ceil(timeoutMs / 1000);
  const sentence =
    action === "start"
      ? `Couldn't start the VM ${name}.`
      : `The VM ${name} didn't shut down, so it stays as it is.`;
  await attempt(sentence, async () => {
    try {
      await incus.change(
        "PUT",
        `${instancePath(name)}/state`,
        { action, timeout, force: false },
        timeoutMs + 15_000,
      );
    } catch (error) {
      // Another start, such as autostart, can win between the status read and this request.
      if (
        action !== "start" ||
        !(error instanceof IncusError) ||
        error.message.trim() !== "The instance is already running"
      ) {
        throw error;
      }
      const after = await incus.find<Instance>(instancePath(name));
      if (after?.status === "Running") return;
      throw error;
    }
  });
}

/**
 * Deletes a VM that machine.toml doesn't have any more, for good. A disk only goes when somebody has named
 * it, when it's the last one that this very VM had, and when nothing else has it now.
 */
export async function deleteVm(
  name: string,
  disk: string | undefined,
  /** Those of machine.toml, and all others that this machine should have. */
  vms: Vm[],
  run: Run,
  memory: Memory,
  paths: Paths,
): Promise<void> {
  const incus = new Incus(paths.incus);
  const now = await incus.find<Instance>(instancePath(name));
  const isLeft =
    now?.config[mark] === "yes" &&
    now.status === "Stopped" &&
    !now.devices.disk;
  if ((now && !isLeft) || vms.some((vm) => vm.name === name)) {
    throw new MachineProblem(
      `${name} is still a VM of this machine, so it can't be deleted.`,
    );
  }
  const isThere =
    disk !== undefined &&
    (await readDatasets(run)).some((one) => one.name === disk);
  if (isThere) {
    const isItsOwn = memory
      .read()
      .leftDisks?.some((one) => one.vm === name && one.disk === disk);
    if (!isItsOwn) {
      throw new MachineProblem(
        `Nobody can tell if ${disk} was really the disk of ${name}, so it stays. If you're sure, delete it with "zfs destroy -r ${disk}".`,
      );
    }
    // A person can have given it to another one, which can also be off now.
    const all = await incus.find<Instance[]>("/1.0/instances?recursion=1");
    const place = realPlace(join(paths.dev, "zvol", disk));
    const other =
      vms.find((vm) => vm.disk === disk) ??
      all?.find((one) => disksOf(one, paths).some((its) => its === place));
    if (other) {
      throw new MachineProblem(
        `${other.name} has the disk of ${name} now, so it stays.`,
      );
    }
  }
  if (now) {
    await attempt(`Couldn't delete the VM ${name}.`, () =>
      incus.change("DELETE", instancePath(name)),
    );
  }
  rmSync(seedPath(name, paths), { force: true });
  if (isThere) {
    // With its own snapshots. When something else was made from one of them, ZFS refuses.
    await must(
      run,
      ["zfs", "destroy", "-r", disk],
      `The VM ${name} is deleted, but its disk ${disk} is still there.`,
    );
  }
  if (disk) forgetDisk({ vm: name, disk }, memory);
}

/** Two systems that write to one disk destroy everything on it, and nothing in Incus prevents that. */
async function checkDisks(
  vm: Instance,
  incus: Incus,
  memory: Memory,
  paths: Paths,
  what = `${vm.name} can't start`,
): Promise<void> {
  const own = disksOf(vm, paths);
  const others =
    (await incus.find<Instance[]>("/1.0/instances?recursion=1")) ?? [];
  const other = others.find(
    (one) =>
      one.name !== vm.name &&
      (one.status !== "Stopped" || isGoingBack(one.name, memory)) &&
      disksOf(one, paths).some((disk) => own.includes(disk)),
  );
  if (!other) return;
  throw new MachineProblem(
    other.status === "Stopped"
      ? `${what}, because ${other.name} has the same disk and is going back to a snapshot.`
      : `${what} while ${other.name} runs, because they have the same disk. Shut down ${other.name} first.`,
  );
}

/** Where the disks of a VM are, with those from its profiles. */
const disksOf = (
  {
    devices,
    expanded_devices: all = devices,
  }: Pick<Instance, "devices" | "expanded_devices">,
  { dev }: Pick<Paths, "dev">,
) =>
  Object.values(all).flatMap(({ type, source }) => {
    if (type !== "disk" || !source?.startsWith("/")) return [];
    // Other files can be on a pool that doesn't answer.
    if (!source.startsWith("/dev/")) return [source];
    return [realPlace(dev + source.slice("/dev".length))];
  });

/** A volume has several names in /dev, which are links to a device such as /dev/zd16. */
function realPlace(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** Where the VMs are, and what the agent remembers about them. */
type Place = { incus: Incus; memory: Memory; paths: Paths };
const start = async (name: string, place: Place) =>
  await setState(name, "start", startMs, place);
const stop = async (name: string, place: Place) =>
  await setState(name, "stop", shutdownSeconds * 1000, place);

async function attempt<T>(
  sentence: string,
  work: () => Promise<T>,
): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof IncusError)) throw error;
    throw new MachineProblem(
      `${sentence} Incus says: ${error.message.slice(0, 300)}`,
    );
  }
}

/** Remembers the VMs that couldn't start with the machine, because their disk was locked. */
export function startLater(vms: Vm[], opened: string[], memory: Memory): void {
  const names = vms
    .filter(
      ({ disk, autostart }) =>
        autostart &&
        opened.some((root) => disk === root || disk.startsWith(`${root}/`)),
    )
    .map(({ name }) => name);
  if (names.length > 0) remember(names, new Date().toISOString(), memory);
}

/** Starts the VMs that have to run and don't, for example after a kill. */
export async function startWaiting(
  memory: Memory,
  paths: Paths,
): Promise<{ name: string; problem: string }[]> {
  const failed: { name: string; problem: string }[] = [];
  const incus = new Incus(paths.incus);
  const place = { incus, memory, paths };
  for (const { name, at } of memory.read().vmsToStart) {
    try {
      const now = await incus.find<Instance>(instancePath(name));
      if (now?.status === "Stopped") {
        await start(name, place);
        forget(name, memory);
        continue;
      }
      const passed = Date.now() - Date.parse(at);
      const isOver = passed < 0 || passed > patience;
      if (!now || isOver) forget(name, memory);
    } catch (error) {
      if (!(error instanceof MachineProblem)) {
        console.error(`Couldn't start the VM ${name}:`, error);
      }
      const problem =
        error instanceof MachineProblem ? error.message : "Incus refused it.";
      failed.push({ name, problem });
    }
  }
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
  const place = { incus, memory, paths };
  const now = await incus.find<Instance>(instancePath(name));
  if (now?.config[mark] !== "yes") {
    throw new MachineProblem(`SnakeDen hasn't made a VM named ${name} here.`);
  }
  if (action !== "stop" && isGoingBack(name, memory)) {
    throw new MachineProblem(halfDone(name));
  }
  if (action === "start") return await start(name, place);
  if (action === "stop") {
    // A person wants it off now, whatever was planned.
    forget(name, memory);
    return await stop(name, place);
  }
  await andStart([name], place, async () => {
    step(`Shutting down ${name}`);
    await stop(name, place);
    step(`Starting ${name}`);
  });
}

/** Those that go back right now, in this process. */
const busy = new WeakMap<Memory, Set<string>>();
const isGoingBack = (name: string, memory: Memory) =>
  memory.read().goingBack?.includes(name) === true;
const halfDone = (name: string) =>
  `Going back to a snapshot of ${name} was interrupted, so its disk is incomplete. Go back again.`;

/**
 * Makes the disk of a VM what it was. Whatever ends this in the middle leaves the VM off, and it can't
 * start before somebody has done it again. Only the beginning and the end need the machine for themselves:
 * the copying can take long, and meanwhile nothing starts from this disk.
 */
export async function undoVm(
  { name, disk }: { name: string; disk: string },
  state: string,
  step: Step,
  run: Run,
  memory: Memory,
  paths: Paths,
  now: Date,
  alone: <T>(work: () => Promise<T>) => Promise<T>,
): Promise<void> {
  const incus = new Incus(paths.incus);
  const place = { incus, memory, paths };
  const others = () =>
    (memory.read().goingBack ?? []).filter((one) => one !== name);
  const all = busy.get(memory) ?? new Set<string>();
  busy.set(memory, all);

  const { autostart, runsAfterwards } = await alone(async () => {
    const before = await attempt(`Couldn't look at the VM ${name}.`, () =>
      incus.find<Instance>(instancePath(name)),
    );
    if (
      before?.config[mark] !== "yes" ||
      before.devices.disk?.source !== `/dev/zvol/${disk}`
    ) {
      throw new MachineProblem(
        `The VM ${name} isn't as its settings say. Look at the changes of this machine first.`,
      );
    }
    const states = (await readStates([disk], run)).get(disk);
    if (!states?.some(({ id }) => id === state)) {
      throw new MachineProblem(`This snapshot of ${name} isn't there anymore.`);
    }
    const isAgain = isGoingBack(name, memory);
    const wasOn = before.status !== "Stopped";
    await checkDisks(before, incus, memory, paths, `${name} can't go back`);
    forget(name, memory);
    if (wasOn) {
      step(`Shutting down ${name}`);
      await stop(name, place);
    }
    try {
      // It could have started while the other one shut down.
      await checkDisks(before, incus, memory, paths, `${name} can't go back`);
      if (!isAgain) {
        // Half of a disk is no state that anybody wants back.
        step("Taking a snapshot");
        await saveState(name, disk, "undo", run, now);
      }
      // Incus would start it with the machine, whatever is on its disk.
      await update(name, { config: { "boot.autostart": "false" } }, incus);
    } catch (error) {
      if (!(error instanceof MachineProblem) || !wasOn) throw error;
      // Nothing has changed yet.
      const isBack = await start(name, place).then(
        () => true,
        () => false,
      );
      throw new MachineProblem(
        `${error.message} ${isBack ? `Nothing has changed, and ${name} runs again.` : `Nothing has changed, but ${name} is off now. Start it.`}`,
      );
    }
    all.add(name);
    const kept = memory.read().goingBackFrom?.find((one) => one.vm === name);
    const from = kept ?? {
      vm: name,
      autostart: before.config["boot.autostart"] === "true",
      ran: wasOn,
    };
    const rest = memory.read().goingBackFrom?.filter((one) => one.vm !== name);
    memory.update({
      goingBack: [...others(), name],
      goingBackFrom: [...(rest ?? []), from],
    });
    return { autostart: from.autostart, runsAfterwards: from.ran || wasOn };
  });

  try {
    await copyBack(name, disk, state, run, paths, step);
  } finally {
    all.delete(name);
  }

  await alone(async () => {
    const rest = memory.read().goingBackFrom?.filter((one) => one.vm !== name);
    memory.update({ goingBack: others(), goingBackFrom: rest });
    const config = { "boot.autostart": String(autostart) };
    await update(name, { config }, incus);
    if (!runsAfterwards) return;
    step(`Starting ${name}`);
    await start(name, place);
  });
}

export async function readVms(
  vms: Vm[],
  run: Run,
  memory: Memory,
  paths: Paths,
  /** The bridge into the network at home. */
  bridge?: string,
): Promise<VmState[]> {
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
  const incus = new Incus(paths.incus);
  const networks = new Map(
    await Promise.all(
      vms.map(async (vm) => {
        const instance = instances?.find(({ name }) => name === vm.name);
        const live =
          instance?.status === "Running"
            ? await liveState(incus, vm.name)
            : undefined;
        return [vm.name, networkOfVm(vm, instance, live, bridge)] as const;
      }),
    ),
  );
  const lasts = rememberAddresses(vms, networks, memory);
  const saved = await readStates(
    vms.flatMap(({ disk }) => (disk.startsWith("/") ? [] : [disk])),
    run,
  );
  return vms.map(({ name, cpus, memory: size, autostart, disk }) => {
    const network = networks.get(name)!;
    const address = mainAddress(network);
    const lastAddress = address ? undefined : lasts.get(name);
    const fileBytes = sizeOfFile(disk);
    const base = {
      ...{ name, cpus, memory: size, autostart },
      ...(address && { address }),
      network: { ...network, ...(lastAddress && { lastAddress }) },
      ...{ states: saved.get(disk), disk },
      ...(fileBytes !== undefined && { fileBytes }),
    };
    if (isGoingBack(name, memory)) {
      const isNow = busy.get(memory)?.has(name);
      const stopped = { ...base, state: "stopped" as const };
      return isNow ? stopped : { ...stopped, problem: halfDone(name) };
    }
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

/** What it takes and not how large it looks, in steps, because each change is told. */
function sizeOfFile(disk: string): number | undefined {
  // Other files can be on a pool that doesn't answer.
  if (!disk.startsWith("/") || disk.startsWith("/mnt/")) return undefined;
  try {
    return Math.round((statSync(disk).blocks * 512) / 1e8) * 1e8;
  } catch {
    return undefined;
  }
}

/** The address that each VM had last, for as long as it has the same network card. */
function rememberAddresses(
  vms: Vm[],
  networks: ReadonlyMap<string, VmNetwork>,
  memory: Memory,
): Map<string, string> {
  const before = memory.read().vmAddresses ?? [];
  const now = vms.flatMap(({ name, mac }) => {
    const address = mainAddress(networks.get(name)!);
    if (address) return { vm: name, mac, address };
    return before.find((one) => one.vm === name && one.mac === mac) ?? [];
  });
  try {
    if (!Bun.deepEquals(before, now)) memory.update({ vmAddresses: now });
  } catch (error) {
    // Nobody misses it, and the VM can say what it wants. The rest of the machine still has to be told.
    console.error("Couldn't remember the addresses of the VMs:", error);
  }
  return new Map(now.map(({ vm, address }) => [vm, address]));
}

/** Only for a VM that SnakeDen has made, and only while it runs. */
export async function openConsole(
  name: string,
  { columns, rows }: { columns: number; rows: number },
  paths: Paths,
): Promise<Opened> {
  const incus = new Incus(paths.incus);
  const now = await attempt(`Couldn't look at the VM ${name}.`, () =>
    incus.find<Instance>(instancePath(name)),
  );
  if (now?.config[mark] !== "yes") {
    throw new MachineProblem(`This machine has no VM named ${name}.`);
  }
  if (now.status !== "Running") {
    throw new MachineProblem(`${name} isn't running. Start it first.`);
  }
  return await attempt(`Couldn't open the console of ${name}.`, () =>
    incus.open<Opened>(`${instancePath(name)}/console`, {
      ...{ type: "console", width: columns, height: rows },
      // Incus has only one, and refuses a second one otherwise. The first one ends.
      force: true,
    }),
  );
}
