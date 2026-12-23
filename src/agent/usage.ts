import { readFile } from "node:fs/promises";
import type { Docker } from "./docker/types.ts";
import { Incus, type Instance } from "./machine/incus.ts";
import { cardsOnHost } from "./machine/vm-network.ts";
import type { UsageReport } from "./protocol.ts";

/** What something has used since it started, and what it holds now. */
type Reading = { cpuSeconds: number; memoryBytes: number };

/** What stays the same for as long as a VM runs. */
type VmProcess = {
  pid: number;
  startedAt: string;
  /** Its network cards, with the names of their other ends. */
  cards: { mac: string; host: string }[];
};

export type UsageOptions = {
  docker: Pick<Docker, "listRunning" | "pidOf">;
  /** The names of the apps. Other containers belong to the system. */
  apps: () => string[];
  /** The names of the VMs that run. */
  vms: () => string[];
  incusSocket: string;
  readText?: (path: string) => Promise<string>;
  now?: () => number;
  /** How long the first look takes, because how busy something is only shows over a while. */
  firstLookMs?: number;
};

/** An older reading would say how busy the machine was on average since then, which isn't now. */
const oldMs = 60_000;
/** Linux counts the time of a processor in hundredths of a second for programs, on x64 and ARM. */
const ticksPerSecond = 100;

/**
 * How busy this machine is, and how much of that is each app and VM. All of it comes from files of Linux,
 * so a look starts no program. Docker and Incus only say where to look.
 */
export class UsageReader {
  private readonly readText: (path: string) => Promise<string>;
  private readonly now: () => number;
  /** The processor time that each part had used at the last look, and the bytes of each network card. */
  private before = new Map<string, number>();
  /** Where Linux counts for each container. */
  private readonly cgroups = new Map<string, string>();
  private last: { at: number; usage: UsageReport } | undefined;
  private looking: Promise<UsageReport> | undefined;
  /** The process of each VM, and when it started, because Linux gives numbers out again. */
  private readonly processes = new Map<string, VmProcess>();

  constructor(private readonly options: UsageOptions) {
    this.readText = options.readText ?? ((path) => readFile(path, "utf8"));
    this.now = options.now ?? (() => performance.now());
  }

  /** Two that ask at the same time get the same answer. */
  read(): Promise<UsageReport> {
    return (this.looking ??= this.look().finally(() => {
      this.looking = undefined;
    }));
  }

  /** For somebody who asks once. A look now would cut the next one of the service short. */
  async readOnce(): Promise<UsageReport> {
    const { last } = this;
    return last && this.now() - last.at < oldMs ? last.usage : this.read();
  }

  private async look(): Promise<UsageReport> {
    if (!this.last || this.now() - this.last.at > oldMs) {
      this.before.clear();
      await this.measure();
      await Bun.sleep(this.options.firstLookMs ?? 1000);
    }
    return await this.measure();
  }

  private async measure(): Promise<UsageReport> {
    const own = new Set(this.options.apps());
    const [containers, vms] = await Promise.all([
      this.readContainers(own).catch(() => []),
      Promise.all(
        this.options.vms().map(async (vm) => ({
          vm,
          known: await this.processOf(vm),
        })),
      ),
    ]);
    // From here on it's quick, so that all numbers are from the same moment.
    const at = this.now();
    const [machine, ofContainers, ofVms] = await Promise.all([
      this.readMachine(),
      Promise.all(
        containers.map(async ({ id, app, path }) => ({
          ...{ key: `container ${id}`, app },
          found: path === undefined ? undefined : await this.readCgroup(path),
        })),
      ),
      Promise.all(
        vms.map(async ({ vm, known }) => ({
          ...{ key: `process ${vm} ${known?.pid}`, vm },
          found: known && (await this.readProcess(known.pid)),
          cards: await this.readCards(known?.cards ?? []),
        })),
      ),
    ]);

    const seconds = this.last ? (at - this.last.at) / 1000 : 0;
    const used = new Map<string, number>();
    const perSecond = (key: string, sum: number): number | undefined => {
      used.set(key, sum);
      const before = this.before.get(key);
      if (before === undefined || seconds <= 0) return undefined;
      return Math.max(0, sum - before) / seconds;
    };
    const coresOf = (key: string, cpuSeconds: number): number | undefined => {
      const cores = perSecond(key, cpuSeconds);
      return cores === undefined ? undefined : round(cores, 0.01);
    };
    const apps = new Map<string, UsageReport["apps"][number]>();
    for (const { key, app, found } of ofContainers) {
      // It has stopped a moment ago.
      if (!found) continue;
      const cores = coresOf(key, found.cpuSeconds);
      const entry = apps.get(app) ?? { app, memoryBytes: 0 };
      entry.memoryBytes += round(found.memoryBytes, 1e6);
      if (cores !== undefined) {
        entry.cores = round((entry.cores ?? 0) + cores, 0.01);
      }
      apps.set(app, entry);
    }
    const runningVms = ofVms.flatMap(({ key, vm, found, cards }) => {
      if (!found) return [];
      const cores = coresOf(key, found.cpuSeconds);
      const memoryBytes = round(found.memoryBytes, 1e6);
      return [
        {
          ...{ vm, ...(cores !== undefined && { cores }), memoryBytes },
          ...(cards.length > 0 && {
            cards: cards.map(({ mac, received, sent }) => {
              const card = `${key} card ${mac}`;
              const receives = perSecond(`${card} received`, received);
              const sends = perSecond(`${card} sent`, sent);
              return {
                ...{ mac, received, sent },
                ...(receives !== undefined &&
                  sends !== undefined && {
                    receivedPerSecond: Math.round(receives),
                    sentPerSecond: Math.round(sends),
                  }),
              };
            }),
          }),
        },
      ];
    });
    // The parts are read a moment apart, and must not add up to more than the whole.
    const parts = [...apps.values(), ...runningVms];
    const partBytes = parts.reduce((sum, one) => sum + one.memoryBytes, 0);
    const partCores = parts.reduce((sum, one) => sum + (one.cores ?? 0), 0);
    const { threads, totalBytes } = machine;
    const cores = coresOf("machine", machine.cpuSeconds);
    const usedBytes = Math.max(round(machine.memoryBytes, 1e6), partBytes);
    const usage: UsageReport = {
      machine: {
        threads,
        ...(cores !== undefined && {
          cores: Math.min(threads, Math.max(cores, round(partCores, 0.01))),
        }),
        memory: { usedBytes: Math.min(usedBytes, totalBytes), totalBytes },
      },
      ...{ apps: [...apps.values()], vms: runningVms },
    };
    this.before = used;
    this.last = { at, usage };
    return usage;
  }

  private async readMachine(): Promise<
    Reading & { threads: number; totalBytes: number }
  > {
    const [stat, memory, arc] = await Promise.all([
      this.readText("/proc/stat"),
      this.readText("/proc/meminfo"),
      // Only a machine with ZFS has it.
      this.readText("/proc/spl/kstat/zfs/arcstats").catch(() => ""),
    ]);
    // proc_stat(5): user, nice, system, idle, iowait, irq, softirq. The rest is in "user" already, or it
    // was taken by the machines that a rented one shares its processor with.
    const [user, nice, system, , , irq, softirq] = numbersAfter(stat, "cpu ");
    const kib = (name: string) => numbersAfter(memory, `${name}:`)[0]! * 1024;
    const totalBytes = kib("MemTotal");
    // Linux doesn't know that ZFS gives its cache back, all but the least that it keeps.
    const [, size = 0] = numbersAfter(arc, "size ");
    const [, least = 0] = numbersAfter(arc, "c_min ");
    const freeable = Math.max(0, size - least);
    return {
      cpuSeconds: (user! + nice! + system! + irq! + softirq!) / ticksPerSecond,
      memoryBytes: Math.max(0, totalBytes - kib("MemAvailable") - freeable),
      threads: stat.match(/^cpu\d+ /gm)?.length ?? 1,
      totalBytes,
    };
  }

  /** The containers of the apps that run. Docker is asked for each one only once. */
  private async readContainers(
    apps: ReadonlySet<string>,
  ): Promise<{ id: string; app: string; path?: string }[]> {
    const { docker } = this.options;
    const running = await docker.listRunning();
    const ids = new Set(running.map(({ id }) => id));
    for (const id of this.cgroups.keys()) {
      if (!ids.has(id)) this.cgroups.delete(id);
    }
    return await Promise.all(
      running
        .filter(({ project }) => apps.has(project))
        .map(async ({ id, project }) => {
          const path = this.cgroups.get(id) ?? (await this.cgroupOf(id));
          if (path !== undefined) this.cgroups.set(id, path);
          return { id, app: project, path };
        }),
    );
  }

  /** A container can have groups of its own inside, and its first process can be in one of them. */
  private async cgroupOf(id: string): Promise<string | undefined> {
    try {
      const pid = await this.options.docker.pidOf(id);
      if (!pid) return undefined;
      const text = await this.readText(`/proc/${pid}/cgroup`);
      return new RegExp(`^0::(/.*?${id}[^/\\n]*)`, "m").exec(text)?.[1];
    } catch {
      return undefined;
    }
  }

  /** https://docs.kernel.org/admin-guide/cgroup-v2.html */
  private async readCgroup(path: string): Promise<Reading | undefined> {
    const read = (file: string) =>
      this.readText(`/sys/fs/cgroup${path}/${file}`);
    try {
      const [cpu, memory, parts] = await Promise.all(
        ["cpu.stat", "memory.current", "memory.stat"].map(read),
      );
      // Linux takes these back as soon as something else needs the memory.
      const cache = ["active_file", "inactive_file", "slab_reclaimable"]
        .map((name) => numbersAfter(parts!, `${name} `)[0] ?? 0)
        .reduce((sum, bytes) => sum + bytes, 0);
      return {
        cpuSeconds: numbersAfter(cpu!, "usage_usec ")[0]! / 1e6,
        memoryBytes: Math.max(0, Number(memory) - cache),
      };
    } catch {
      return undefined;
    }
  }

  /** A VM is one process, and its memory is that of the process without the files of the program. */
  private async readProcess(pid: number): Promise<Reading | undefined> {
    try {
      const [stat, status] = await Promise.all([
        this.readText(`/proc/${pid}/stat`),
        this.readText(`/proc/${pid}/status`),
      ]);
      const { ticks } = readStat(stat);
      const memoryBytes = ["RssAnon", "RssShmem", "HugetlbPages"]
        .map((name) => (numbersAfter(status, `${name}:`)[0] ?? 0) * 1024)
        .reduce((sum, bytes) => sum + bytes, 0);
      return { cpuSeconds: ticks / ticksPerSecond, memoryBytes };
    } catch {
      return undefined;
    }
  }

  /** Linux counts at the end of the cable on this machine, so what comes in there is what the VM sends. */
  private async readCards(
    cards: VmProcess["cards"],
  ): Promise<{ mac: string; received: number; sent: number }[]> {
    const all = await Promise.all(
      cards.map(async ({ mac, host }) => {
        const read = async (name: string) =>
          Number(
            await this.readText(`/sys/class/net/${host}/statistics/${name}`),
          );
        try {
          const [sent, received] = await Promise.all([
            read("rx_bytes"),
            read("tx_bytes"),
          ]);
          return { mac, received: received!, sent: sent! };
        } catch {
          return undefined;
        }
      }),
    );
    return all.flatMap((one) => one ?? []);
  }

  /** Asks Incus only when the VM has another process than before. */
  private async processOf(vm: string): Promise<VmProcess | undefined> {
    const startOf = async (pid: number) =>
      readStat(await this.readText(`/proc/${pid}/stat`)).startedAt;
    const known = this.processes.get(vm);
    if (known) {
      const startedAt = await startOf(known.pid).catch(() => undefined);
      if (startedAt === known.startedAt) return known;
      this.processes.delete(vm);
    }
    try {
      const incus = new Incus(this.options.incusSocket);
      const [state, instance] = await Promise.all([
        incus.find<{ pid?: number }>(`/1.0/instances/${vm}/state`, 5_000),
        incus
          .find<Instance>(`/1.0/instances/${vm}`, 5_000)
          .catch(() => undefined),
      ]);
      const pid = state?.pid;
      if (!pid || pid <= 0) return undefined;
      const cards = instance ? cardsOnHost(instance) : [];
      const found = { pid, startedAt: await startOf(pid), cards };
      // Without its cards, the next look asks again.
      if (instance) this.processes.set(vm, found);
      return found;
    } catch {
      return undefined;
    }
  }
}

/** The numbers in the line that starts with these words. */
function numbersAfter(text: string, start: string): number[] {
  const line = text.split("\n").find((one) => one.startsWith(start));
  return line?.slice(start.length).match(/\d+/g)?.map(Number) ?? [];
}

/** proc_pid_stat(5). The name of the program comes second and can have spaces and brackets in it. */
function readStat(text: string): { ticks: number; startedAt: string } {
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ");
  return {
    ticks: Number(fields[11]) + Number(fields[12]),
    startedAt: fields[19]!,
  };
}

/** Without digits that only make noise. */
function round(value: number, step: number): number {
  const steps = Math.round(value / step);
  return step < 1 ? steps / Math.round(1 / step) : steps * step;
}
