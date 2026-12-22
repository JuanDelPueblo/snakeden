import type { Types } from "komodo_client";
import { type DriverUpdate, Problem } from "../../core/drivers.ts";
import type { Alert, Automation, Machine } from "../../core/types.ts";
import { translateAlerts } from "./alerts.ts";
import { type Client, isPassing } from "./api.ts";
import {
  type AppsWorld,
  buildApps,
  type Details,
  type KnownApp,
} from "./apps.ts";
import { translateAutomations } from "./automations.ts";
import { lastFailure } from "./changes.ts";
import { type ConfigNames, translateSync } from "./config.ts";
import type { Labels } from "./labels.ts";

export type MachineEntry = { id: string; name: string; komodoServer: string };

const statsInterval = 300_000;
const gib = 1024 ** 3;
/** Without a limit Komodo gives 50 entries and doesn't say that there are more. */
const all = { limit: 0 };

/** Reads from Komodo and remembers what is expensive to ask for or gone when a machine is off. */
export function createReader(client: Client, machines: MachineEntry[]) {
  let apps: KnownApp[] = [];
  let automations: Automation[] = [];
  let servers: Types.ServerListItem[] = [];
  const appsByKomodoId = new Map<string, { id: string; name: string }>();
  /** Why the last run of an automation failed, by its id and the time of that run. */
  const failures = new Map<string, string | undefined>();
  const checkedAt = new Map<string, string>();

  /** What each server's Docker had when it last answered, by server id. */
  const remembered = new Map<
    string,
    { containers: Types.ContainerListItem[]; services: Types.StackService[] }
  >();
  const details = new Map<string, Details>();
  const configLabels = new Map<string, Record<string, Labels>>();
  const crashedAt = new Map<string, number>();
  const stats = new Map<string, MachineStats>();
  const missingSince = new Map<string, string>();

  async function readApps(): Promise<DriverUpdate> {
    const [serverList, stacks, services, deployments, containers, { alerts }] =
      await Promise.all([
        client.read("ListServers", all),
        client.read("ListStacks", all),
        client.read("ListAllStackServices", all),
        client.read("ListDeployments", all),
        client.read("ListAllContainers", all),
        client.read("ListAlerts", { query: { resolved: false } }),
      ]);
    servers = serverList;
    const usesSwarm = [...stacks, ...deployments].some(
      ({ info }) => info.swarm_id !== "",
    );
    const world: AppsWorld = {
      machines,
      servers,
      swarms: usesSwarm ? await client.read("ListSwarms", all) : [],
      stacks,
      services,
      deployments,
      containers,
      details,
      configLabels,
      crashing: new Set(),
    };
    keepWhatIsOffline(world);
    await Promise.all([
      readDetails(world.containers),
      readConfigLabels(stacks, world),
      readStats(),
    ]);
    world.crashing = findCrashing(world.containers);

    apps = buildApps(world);
    appsByKomodoId.clear();
    for (const { id, name } of [...stacks, ...deployments]) {
      const app = apps.find(
        ({ komodoName, source }) => komodoName === name && source !== "outside",
      );
      if (app) appsByKomodoId.set(id, app);
    }
    return {
      machines: describeMachines(),
      apps: apps.map(
        ({
          source: _source,
          komodoName: _komodoName,
          server: _server,
          swarm: _swarm,
          containers: _containers,
          runsKomodo: _runsKomodo,
          ...app
        }) => app,
      ),
      alerts: [
        ...missingMachines(),
        ...translateAlerts(alerts, {
          machines: machinesById(),
          apps: appsByKomodoId,
        }),
      ],
    };
  }

  /** Komodo lists no containers for a machine that is off. Its apps stay, in an unknown state. */
  function keepWhatIsOffline(world: AppsWorld) {
    for (const { id, info } of world.servers) {
      const containers = world.containers.filter(
        ({ server_id }) => server_id === id,
      );
      const names = new Set(containers.map(({ name }) => name));
      if (info.state === "Ok" && !info.err) {
        const services = world.services.filter(
          ({ container }) => container?.server_id === id,
        );
        remembered.set(id, { containers, services });
        continue;
      }
      const last = remembered.get(id);
      if (!last) continue;
      world.containers.push(
        ...last.containers
          .filter(({ name }) => !names.has(name))
          .map((container) => ({
            ...container,
            state: "" as Types.ContainerStateStatusEnum,
          })),
      );
      const stacks = new Set(last.services.map(({ stack_id }) => stack_id));
      world.services = [
        ...world.services.filter(({ stack_id }) => !stacks.has(stack_id)),
        ...last.services,
      ];
    }
  }

  /** Komodo leaves labels out of its lists. They can't change, so each container is asked once. */
  async function readDetails(containers: Types.ContainerListItem[]) {
    const ids = new Set(containers.map(({ id }) => id));
    for (const id of details.keys()) if (!ids.has(id)) details.delete(id);
    const listed = machinesById();
    const unknown = containers.filter(
      ({ id, state, server_id }) =>
        id && state && !details.has(id) && listed.has(server_id ?? ""),
    );
    await inTurns(unknown, async ({ id, name, server_id }) => {
      const container = await client
        .read("InspectContainer", { server: server_id!, container: name })
        // If the key may not look inside, asking again won't help. The app keeps a plain name.
        .catch((error): Types.Container | undefined =>
          isPassing(error) ? undefined : { Id: id },
        );
      // Another container can have the same name by now.
      if (!container || container.Id !== id) return;
      details.set(id!, {
        labels: container.Config?.Labels ?? {},
        restartPolicy: container.HostConfig?.RestartPolicy?.Name ?? "",
      });
    });
  }

  /** Without containers, and in a swarm, the config that was deployed last has the labels. */
  async function readConfigLabels(
    stacks: Types.StackListItem[],
    { services }: AppsWorld,
  ) {
    const running = new Set(
      services
        .filter(({ container }) => container)
        .map(({ stack_id }) => stack_id),
    );
    for (const id of configLabels.keys()) {
      if (running.has(id)) configLabels.delete(id);
    }
    const unknown = stacks.filter(
      ({ id, info }) =>
        !running.has(id) &&
        !configLabels.has(id) &&
        (info.state === "down" || info.swarm_id !== ""),
    );
    await inTurns(unknown, async ({ id }) => {
      const { info } = await client.read("GetStack", { stack: id });
      configLabels.set(id, labelsInConfig(info?.deployed_config));
    });
  }

  /** The server list has no single disks and no start time. Both change slowly. */
  async function readStats() {
    const listed = machinesById();
    const old = servers.filter(({ id, info }) => {
      if (info.state !== "Ok") stats.delete(id);
      const last = stats.get(id);
      return (
        listed.has(id) &&
        info.state === "Ok" &&
        (!last || Date.now() - last.readAt > statsInterval)
      );
    });
    await inTurns(old, async ({ id }) => {
      const known = stats.get(id);
      const [system, processes] = await Promise.all([
        client.read("GetSystemStats", { server: id }).catch(() => undefined),
        known
          ? undefined
          : client
              .read("ListSystemProcesses", { server: id })
              .catch(() => undefined),
      ]);
      stats.set(id, {
        readAt: Date.now(),
        disk: system && appsDisk(system.disks),
        startedAt: known?.startedAt ?? (processes && startTime(processes)),
      });
    });
  }

  /** A crashing container looks like a running one between two tries, for a few seconds. */
  function findCrashing(containers: Types.ContainerListItem[]) {
    const now = Date.now();
    const crashing = new Set<string>();
    for (const { id = "", state, status = "" } of containers) {
      if (state === "restarting") crashedAt.set(id, now);
      const young = /^Up (Less than a second|\d+ seconds?|About a minute)/;
      const last = crashedAt.get(id);
      if (last && now - last < 5 * 60_000 && young.test(status)) {
        crashing.add(id);
      }
    }
    for (const [id, at] of crashedAt) {
      if (now - at > 5 * 60_000) crashedAt.delete(id);
    }
    return crashing;
  }

  function machinesById() {
    const byId = new Map<string, MachineEntry>();
    for (const { id, name } of servers) {
      const machine = machines.find(
        ({ komodoServer }) => komodoServer === name,
      );
      if (machine) byId.set(id, machine);
    }
    return byId;
  }

  function describeMachines(): DriverUpdate["machines"] {
    const listed = machinesById();
    return servers.flatMap(({ id, info }) => {
      const machine = listed.get(id);
      if (!machine) return [];
      const online = info.state === "Ok";
      const now = online ? info.stats : undefined;
      const { disk, startedAt } = stats.get(id) ?? {};
      return {
        id: machine.id,
        capabilities: ["apps"],
        online,
        cpuUse: now ? now.cpu_perc / 100 : undefined,
        memory: now ? usage(now.mem_used_gb, now.mem_total_gb) : undefined,
        disk,
        startedAt,
      };
    });
  }

  function missingMachines(): Alert[] {
    return machines.flatMap(({ id, name, komodoServer }) => {
      if (servers.some((server) => server.name === komodoServer)) {
        missingSince.delete(id);
        return [];
      }
      const since = missingSince.get(id) ?? new Date().toISOString();
      missingSince.set(id, since);
      return {
        id: `komodo/missing/${id}`,
        source: "komodo",
        machineId: id,
        level: "warning",
        title: `Komodo doesn't know ${name}`,
        text: `It has no server called "${komodoServer}". Correct komodo_server in the machine list.`,
        since,
      };
    });
  }

  async function readAutomations(): Promise<Automation[]> {
    const [procedures, actions, fullProcedures, fullActions] =
      await Promise.all([
        client.read("ListProcedures", all),
        client.read("ListActions", all),
        client.read("ListFullProcedures", all),
        client.read("ListFullActions", all),
      ]);
    automations = [
      ...translateAutomations("procedure", procedures, fullProcedures),
      ...translateAutomations("action", actions, fullActions),
    ];
    await readFailures([...procedures, ...actions]);
    return automations;
  }

  /** The list only says that a run failed. The reason is in the record of the run. */
  async function readFailures(items: { id: string; name: string }[]) {
    const known = new Map(failures);
    failures.clear();
    const failed = automations.filter(({ lastRun }) => !lastRun?.succeeded);
    await inTurns(failed, async ({ id, lastRun }) => {
      if (!lastRun) return;
      const key = `${id} ${lastRun.at}`;
      const [kind, name] = id.split(/\/(.*)/s);
      const type = kind === "action" ? "Action" : "Procedure";
      const item = items.find((one) => one.name === name);
      try {
        failures.set(
          key,
          known.has(key) || !item
            ? known.get(key)
            : await lastFailure(client, type, item.id),
        );
      } catch {
        // The next look tries again. The rest of the list is worth showing without it.
      }
      lastRun.problem = failures.get(key);
    });
  }

  async function readConfigSources() {
    const syncs = await client.read("ListFullResourceSyncs", all);
    const names: ConfigNames = {
      apps: appsByKomodoId,
      machines: new Map(
        machines.map(({ komodoServer, name }) => [komodoServer, name]),
      ),
    };
    return syncs
      .filter(({ template }) => !template)
      .map((sync) => ({
        ...translateSync(sync, names),
        checkedAt: checkedAt.get(sync.name),
      }));
  }

  return {
    apps: readApps,
    automations: readAutomations,
    configSources: readConfigSources,
    /** Komodo doesn't say when it last asked Git, so this counts only the times that the den knows. */
    configChecked(sync: string) {
      checkedAt.set(sync, new Date().toISOString());
    },
    knownApps: () => apps,
    automationName(id: string) {
      const found = automations.find((automation) => automation.id === id);
      if (!found)
        throw new Problem("This automation isn't there any more.", 404);
      return found.name;
    },
  };
}

type MachineStats = {
  readAt: number;
  disk?: Machine["disk"];
  startedAt?: string;
};

function usage(usedGib: number, totalGib: number) {
  return {
    usedBytes: Math.round(usedGib * gib),
    totalBytes: Math.round(totalGib * gib),
  };
}

/**
 * Docker mounts /etc/hostname into Periphery from the place where it keeps its own data, so in a
 * container that is the disk of the apps. Outside a container it is the longest path around that place.
 */
export function appsDisk(disks: Types.SingleDiskUsage[]): Machine["disk"] {
  const mounts = ["/etc/hostname", "/etc/hosts", "/etc/resolv.conf"];
  const disk =
    disks.find(({ mount }) => mounts.includes(mount)) ??
    ["/var/lib/docker", "/var/lib", "/var", "/etc/komodo", "/"]
      .map((path) => disks.find(({ mount }) => mount === path))
      .find((found) => found !== undefined);
  return disk && usage(disk.used_gb, disk.total_gb);
}

/**
 * Komodo doesn't know when a machine started, but its first process does. That needs the /proc of the
 * machine, as in Komodo's own compose file. Otherwise process 1 is Periphery's container, and the
 * kernel's process 2 is missing.
 */
function startTime(processes: Types.SystemProcess[]): string | undefined {
  const [first, second] = [1, 2].map((id) =>
    processes.find(({ pid }) => pid === id),
  );
  return first?.start_time && second?.name === "kthreadd"
    ? new Date(first.start_time).toISOString()
    : undefined;
}

export function labelsInConfig(
  config: string | undefined,
): Record<string, Labels> {
  type Service = { labels?: Labels; deploy?: { labels?: Labels } };
  type Config = { services?: Record<string, Service> } | null;
  try {
    const { services = {} } = (Bun.YAML.parse(config ?? "") as Config) ?? {};
    return Object.fromEntries(
      Object.entries(services).map(([name, service]) => [
        name,
        { ...service.labels, ...service.deploy?.labels },
      ]),
    );
  } catch {
    // Without the config, the app keeps a plain name.
    return {};
  }
}

/** Runs a few at a time, because each one makes a small server ask a machine. */
async function inTurns<T>(items: T[], run: (item: T) => Promise<void>) {
  const queue = items.values();
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (const item of queue) await run(item);
    }),
  );
}
