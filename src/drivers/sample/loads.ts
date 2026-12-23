import type { MachineLoad, Needs, VmTraffic } from "../../core/types.ts";
import {
  backup,
  cloud,
  garage,
  GiB,
  type Homelab,
  home,
  withVmActions,
} from "./homelab.ts";

const sizes = new Map([
  [home, { threads: 12, gib: 32 }],
  [cloud, { threads: 2, gib: 4 }],
  [backup, { threads: 4, gib: 4 }],
  [garage, { threads: 4, gib: 16 }],
]);

/** How busy the machines are now. It's a little different each time. */
export function sampleLoads(homelab: Homelab): MachineLoad[] {
  return homelab.machines
    .filter(({ online }) => online)
    .map(({ id }) => {
      const { threads, gib } = sizes.get(id) ?? { threads: 4, gib: 16 };
      const totalBytes = gib * GiB;
      const apps = homelab.apps.flatMap((app, i): Needs[] =>
        app.machineId === id && app.state === "running"
          ? [
              {
                id: app.id,
                memoryBytes: (90 + ((i * 173) % 900)) * 1024 ** 2,
                cores: hundredths((((i * 7) % 30) / 100) * vary(0.5)),
              },
            ]
          : [],
      );
      // Now and then something needs the processor for a moment.
      const busy = apps[Math.floor(Math.random() * apps.length)];
      if (busy && Math.random() < 0.08) busy.cores = hundredths(threads / 2);
      const vms = homelab.vms
        .filter((vm) => vm.machineId === id && vm.state === "running")
        .map((vm) => ({
          id: vm.id,
          memoryBytes: 0.7 * vm.memoryBytes,
          cores: hundredths(0.1 * vm.cpus * vary(0.5)),
          cards: (withVmActions(vm).network?.cards ?? []).map(({ mac }) => ({
            ...{ mac, ...sampleTraffic() },
          })),
        }));
      const parts = [...apps, ...vms];
      const needed = parts.reduce((sum, one) => sum + one.memoryBytes, 0);
      const fits = Math.min(1, (0.6 * totalBytes) / needed);
      for (const one of parts) {
        one.memoryBytes =
          Math.round((one.memoryBytes * fits * vary(0.01)) / 1e6) * 1e6;
      }
      const used = parts.reduce((sum, one) => sum + one.memoryBytes, 0);
      const cores = parts.reduce((sum, one) => sum + one.cores!, 0);
      return {
        ...{ machineId: id, threads, apps, vms },
        cores: Math.min(
          threads,
          hundredths(cores + 0.02 * threads * vary(0.5)),
        ),
        memory: {
          usedBytes: Math.round(used + 0.06 * totalBytes * vary(0.05)),
          totalBytes,
        },
      };
    });
}

/** More with each second, as it would be. */
function sampleTraffic(): VmTraffic {
  const seconds = performance.now() / 1000;
  return {
    receivedBytes: Math.round(18.4e9 + seconds * 42_000),
    sentBytes: Math.round(6.2e9 + seconds * 11_000),
    receivedPerSecond: Math.round(42_000 * vary(0.5)),
    sentPerSecond: Math.round(11_000 * vary(0.5)),
  };
}

const vary = (share: number) => 1 + (Math.random() * 2 - 1) * share;
const hundredths = (value: number) => Math.round(value * 100) / 100;
