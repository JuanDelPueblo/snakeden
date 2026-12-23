import type { App, Machine, MachineLoad, Vm } from "@/core/types.ts";
import { useDen, useLoad } from "@/web/live.ts";

/** How busy a machine is. While the numbers are on their way, all of them are 0. */
export type Busy = Required<MachineLoad> & { isPending: boolean };

/**
 * Undefined for a machine that is offline, because how busy it was before says nothing, and for one that never
 * tells it, because its agent is too old.
 */
export function busyOf(
  { id, online, tellsLoad }: Machine,
  load: MachineLoad | undefined,
  { apps = [], vms = [] }: { apps?: App[]; vms?: Vm[] },
): Busy | undefined {
  if (online === false) return undefined;
  if (load?.memory && load.cores !== undefined && load.threads) {
    const { cores, threads, memory } = load;
    return { ...load, cores, threads, memory, isPending: false };
  }
  if (!tellsLoad) return undefined;
  // Those that will have a part of it, so that the lists have their size already.
  const running = (all: (App | Vm)[]) =>
    all
      .filter(({ machineId }) => machineId === id)
      .filter(({ state }) => state !== "stopped" && state !== "unknown")
      .map((one) => ({ id: one.id, cores: 0, memoryBytes: 0 }));
  return {
    ...{ machineId: id, threads: 1, cores: 0, isPending: true },
    memory: { usedBytes: 0, totalBytes: 0 },
    apps: running(apps),
    vms: running(vms),
  };
}

export function useBusy(machine: Machine): Busy | undefined {
  const [apps, vms] = [useDen("apps"), useDen("vms")];
  return busyOf(machine, useLoad(machine.id), { apps, vms });
}
