import type { Types } from "komodo_client";
import { type DriverUpdate, Problem } from "../../core/drivers.ts";
import { logError } from "../../core/log.ts";
import type { Alert, Automation, Machine } from "../../core/types.ts";
import { dockerMounts, dockerSilent, translateAlerts } from "./alerts.ts";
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
import { composeFiles, type ConfigRepo, findUndeployed } from "./files.ts";
import { helperPrefix } from "./jobs.ts";
import type { Labels } from "./labels.ts";

export type MachineEntry = {
  id: string;
  name: string;
  komodoServer: string;
  /** It was added in the den, which also made its server in Komodo. */
  joined?: true;
};

const statsInterval = 300_000;
/** A machine that joins may need this long to download Komodo's program. */
const arrivalTime = 15 * 60_000;
const gib = 1024 ** 3;
/** Without a limit Komodo gives 50 entries and doesn't say that there are more. */
const all = { limit: 0 };

/** Reads from Komodo and remembers what is expensive to ask for or gone when a machine is off. */
export function createReader(
  client: Client,
  machines: MachineEntry[],
  /** Called when details of apps or machines arrive after a report that lacked them. */
  onNews: () => void,
  {
    patienceMs = 3000,
    repo,
    watchesDisks,
  }: {
    /** Details that arrive within this time are in the first report, so that no name changes on screen. */
    patienceMs?: number;
    repo?: ConfigRepo;
    watchesDisks?: (machineId: string) => boolean;
  } = {},
) {
  let apps: KnownApp[] = [];
  let automations: Automation[] = [];
  let servers: Types.ServerListItem[] = [];
  const appsByKomodoId = new Map<string, (typeof apps)[number]>();
  /** Why the last run of an automation failed, by its id and the time of that run. */
  const failures = new Map<string, string | undefined>();
  const checkedAt = new Map<string, string>();

  /** What each server's Docker had when it last answered, by server id. */
  const remembered = new Map<
    string,
    { containers: Types.ContainerListItem[]; services: Types.StackService[] }
  >();
  const details = new Map<string, Details>();
  /** The containers whose details still are those of the one that they replaced. */
  const borrowed = new Set<string>();
  /** One question about details that runs, because a machine that hangs must not get more of them. */
  let asking: Promise<unknown> | undefined;
  let lastContainers: Types.ContainerListItem[] = [];
  const configLabels = new Map<string, Record<string, Labels>>();
  const crashedAt = new Map<string, number>();
  const stats = new Map<string, MachineStats>();
  const missingSince = new Map<string, string>();
  /** The servers of machines that joined, once they have answered. */
  const arrived = new Set<string>();
  /** The machines that Komodo has known. */
  const seen = new Set<string>();
  /** Since when the Docker of a server doesn't answer, by server id. */
  const silentSince = new Map<string, string>();

  async function readApps(): Promise<DriverUpdate> {
    const [
      serverList,
      allStacks,
      allServices,
      allDeployments,
      allContainers,
      { alerts },
      fullStacks,
      gitRepos,
    ] = await Promise.all([
      client.read("ListServers", all),
      client.read("ListStacks", all),
      client.read("ListAllStackServices", all),
      client.read("ListDeployments", all),
      client.read("ListAllContainers", all),
      client.read("ListAlerts", { query: { resolved: false } }),
      repo ? client.read("ListFullStacks", all) : [],
      repo ? client.read("ListFullRepos", all) : [],
    ]);
    servers = serverList;
    const isHelper = (name = "") => name.startsWith(helperPrefix);
    const services = allServices.filter(({ stack_id }) =>
      allStacks.some(({ id, name }) => id === stack_id && !isHelper(name)),
    );
    const containers = allContainers.filter(({ name }) => !isHelper(name));
    await findSilentDocker(containers);
    // Komodo 2.3 calls them "down" then.
    const asKnown = <T extends { info: { server_id: string; state: string } }>(
      item: T,
    ): T =>
      silentSince.has(item.info.server_id)
        ? { ...item, info: { ...item.info, state: "unknown" } }
        : item;
    const stacks = allStacks.filter(({ name }) => !isHelper(name)).map(asKnown);
    const deployments = allDeployments.map(asKnown);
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
    keepDetails(world.containers);
    await askInTime(() =>
      Promise.all([
        readDetails(world.containers),
        readConfigLabels(stacks, world),
        readStats(),
      ]),
    );
    world.crashing = findCrashing(world.containers);
    const arriving = findArriving();

    apps = buildApps(world, apps);
    appsByKomodoId.clear();
    const linkApps = (
      source: KnownApp["source"],
      items: { id: string; name: string }[],
    ) => {
      for (const { id, name } of items) {
        const app = apps.find(
          (one) => one.komodoName === name && one.source === source,
        );
        if (app) appsByKomodoId.set(id, app);
      }
    };
    linkApps("stack", stacks);
    linkApps("deployment", deployments);
    return {
      machines: describeMachines(arriving),
      apps: apps.map(
        ({
          source: _source,
          komodoName: _komodoName,
          server: _server,
          swarm: _swarm,
          canDeploy: _canDeploy,
          containers: _containers,
          runsKomodo: _runsKomodo,
          runsDen: _runsDen,
          needed: _needed,
          ...app
        }) => app,
      ),
      alerts: [
        ...missingMachines(),
        ...silentDockers([...stacks, ...deployments], alerts),
        ...translateAlerts(alerts, {
          machines: machinesById(),
          apps: appsByKomodoId,
          notOffline: new Set([
            ...arriving,
            ...servers
              .filter(({ info }) => info.state === "Ok")
              .map(({ id }) => id),
          ]),
          watchesDisks,
          diskAt,
        }),
      ],
      ...(repo && {
        appFiles: stacks.flatMap((stack) => {
          const app = appsByKomodoId.get(stack.id);
          const { config = {}, info } =
            fullStacks.find(({ name }) => name === stack.name) ?? {};
          const linked = gitRepos.find(
            ({ _id }) => _id?.$oid === stack.info.linked_repo,
          );
          const files = composeFiles(repo, stack.info, config, linked);
          if (files.length === 0 || stack.template) return [];
          // An app that the den doesn't show still uses its files.
          const appId = app?.id ?? stack.id;
          const { canDeploy, state, needed } =
            apps.find(({ id }) => id === app?.id) ?? {};
          // While a machine is off, nothing can be started there either. But that ends by itself.
          const isLocked = canDeploy === false && state !== "unknown";
          return [
            {
              appId,
              files,
              undeployed: findUndeployed(repo, stack.info, config, info),
              // Komodo sends null for one that never started, whatever its types say.
              runs: stack.info.deployed_hash ?? undefined,
              ...(isLocked && { locked: true }),
              ...(needed && { needed: true }),
            },
          ];
        }),
      }),
    };
  }

  /**
   * Komodo 2.3 says that all is well with a machine whose Docker doesn't answer, and that it has no
   * containers. But every Docker has networks, and those are missing then too.
   */
  async function findSilentDocker(containers: Types.ContainerListItem[]) {
    const listed = machinesById();
    const busy = new Set(containers.map(({ server_id }) => server_id));
    const empty = servers.filter(
      ({ id, info }) =>
        listed.has(id) && info.state === "Ok" && !info.err && !busy.has(id),
    );
    const silent = new Set<string>();
    await inTurns(empty, async ({ id }) => {
      const networks = await client
        .read("ListNetworks", { server: id })
        .catch((error: unknown) => {
          if (isPassing(error)) throw error;
        });
      if (networks?.length === 0) silent.add(id);
    });
    for (const id of silentSince.keys()) {
      if (!silent.has(id)) silentSince.delete(id);
    }
    for (const id of silent) {
      if (!silentSince.has(id)) silentSince.set(id, new Date().toISOString());
    }
  }

  /** Komodo lists no containers for a machine that is off. Its apps stay, in an unknown state. */
  function keepWhatIsOffline(world: AppsWorld) {
    for (const { id, info } of world.servers) {
      const containers = world.containers.filter(
        ({ server_id }) => server_id === id,
      );
      const names = new Set(containers.map(({ name }) => name));
      if (info.state === "Ok" && !info.err && !silentSince.has(id)) {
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

  /** Waits for the details, but not for ever: a single container that hangs would hold up everything. */
  async function askInTime(ask: () => Promise<unknown>) {
    if (asking) return;
    let late = false;
    // The first look asks about every container. Browsers still show what they had until it's done.
    const patience = apps.length === 0 ? 3 * patienceMs : patienceMs;
    asking = ask()
      .catch((error: unknown) => {
        if (!late) throw error;
        logError("Details from Komodo couldn't be understood", error);
      })
      .finally(() => {
        asking = undefined;
        if (late) onNews();
      });
    await Promise.race([asking, Bun.sleep(patience).then(() => (late = true))]);
  }

  /** Forgets containers that are gone. A new one looks like the one that it replaced at first. */
  function keepDetails(containers: Types.ContainerListItem[]) {
    const placeOf = ({ server_id, name }: Types.ContainerListItem) =>
      `${server_id}/${name}`;
    const known = new Map<string, Details>();
    for (const container of lastContainers) {
      const found = details.get(container.id ?? "");
      if (found) known.set(placeOf(container), found);
    }
    lastContainers = containers;
    for (const container of containers) {
      const last = known.get(placeOf(container));
      if (!container.id || !last || details.has(container.id)) continue;
      details.set(container.id, last);
      borrowed.add(container.id);
    }
    const ids = new Set(containers.map(({ id }) => id));
    for (const id of details.keys()) if (!ids.has(id)) details.delete(id);
    for (const id of borrowed) if (!ids.has(id)) borrowed.delete(id);
  }

  /** Komodo leaves labels out of its lists. They can't change, so each container is asked until it answers. */
  async function readDetails(containers: Types.ContainerListItem[]) {
    const listed = machinesById();
    const unknown = containers.filter(
      ({ id, state, server_id }) =>
        id &&
        state &&
        (!details.has(id) || borrowed.has(id)) &&
        listed.has(server_id ?? ""),
    );
    const ask = async ({ id, name, server_id }: Types.ContainerListItem) => {
      const container = await client
        .read("InspectContainer", { server: server_id!, container: name })
        // Also when the key may not look inside. The label for "never stop this" stays unknown then.
        .catch(() => undefined);
      // Another container can have the same name by now.
      if (!container || container.Id !== id) return;
      details.set(id!, {
        labels: container.Config?.Labels ?? {},
        restartPolicy: container.HostConfig?.RestartPolicy?.Name ?? "",
      });
      borrowed.delete(id!);
    };
    // Each machine has its own turns, so that one that hangs doesn't hold up the others.
    const byMachine = Map.groupBy(unknown, ({ server_id }) => server_id);
    await Promise.all(
      [...byMachine.values()].map((containers) => inTurns(containers, ask)),
    );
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
        // A swarm never has containers here, so nothing shows that it got a newer config.
        (info.swarm_id !== "" ||
          (info.state === "down" && !configLabels.has(id))),
    );
    await inTurns(unknown, async ({ id }) => {
      const config = await client
        .read("GetStack", { stack: id })
        .then(({ info }) => info?.deployed_config ?? "")
        .catch((error) => (isPassing(error) ? undefined : ""));
      if (config !== undefined) configLabels.set(id, labelsInConfig(config));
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
        client
          .read("ListSystemProcesses", { server: id })
          .catch(() => undefined),
      ]);
      stats.set(id, {
        readAt: Date.now(),
        mounts: system?.disks,
        disks: system && listDisks(system.disks),
        startedAt: (processes && startTime(processes)) ?? known?.startedAt,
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

  /**
   * The den makes the server first, and then the machine connects to it. Until then the machine is on
   * its way and not offline. Komodo doesn't say whether a server ever answered, but its id has its age.
   */
  function findArriving(): Set<string> {
    const arriving = new Set<string>();
    for (const [id, { joined }] of machinesById()) {
      if (!joined || arrived.has(id)) continue;
      const isOk = servers.some(
        (server) => server.id === id && server.info.state === "Ok",
      );
      const madeAt = parseInt(id.slice(0, 8), 16) * 1000;
      if (isOk) arrived.add(id);
      else if (Date.now() - madeAt < arrivalTime) arriving.add(id);
    }
    return arriving;
  }

  function describeMachines(arriving: Set<string>): DriverUpdate["machines"] {
    const listed = machinesById();
    return servers.flatMap(({ id, info }) => {
      const machine = listed.get(id);
      if (!machine || arriving.has(id)) return [];
      const online = info.state === "Ok";
      const now = online ? info.stats : undefined;
      const { disks, startedAt } = stats.get(id) ?? {};
      return {
        id: machine.id,
        capabilities: repo ? ["apps", "installs"] : ["apps"],
        online,
        cpuUse: now ? now.cpu_perc / 100 : undefined,
        memory: now ? usage(now.mem_used_gb, now.mem_total_gb) : undefined,
        disks,
        startedAt,
      };
    });
  }

  function diskAt(server: string, path: string) {
    const { mounts = [], disks = [] } = stats.get(server) ?? {};
    const place = mounts.find(({ mount }) => mount === path);
    if (!place) return undefined;
    const { usedBytes, totalBytes } = usage(place.used_gb, place.total_gb);
    return disks.find(
      (disk) =>
        disk.usage.totalBytes === totalBytes &&
        Math.abs(disk.usage.usedBytes - usedBytes) < sameUse * gib,
    );
  }

  /** Komodo 2.4 has such an alert itself. Neither has one for a machine without apps. */
  function silentDockers(
    items: { info: { server_id: string } }[],
    alerts: Types.Alert[],
  ): Alert[] {
    return [...machinesById()].flatMap(([server, { id, name }]) => {
      const since = silentSince.get(server);
      const isKnown = alerts.some(
        ({ data, target }) =>
          data.type === "ServerDockerUnavailable" && target.id === server,
      );
      const hasApps = items.some(({ info }) => info.server_id === server);
      if (!since || isKnown || !hasApps) return [];
      return {
        // The same as from Komodo itself, whose own alert can follow this one.
        id: `komodo/ServerDockerUnavailable/${server}`,
        source: "komodo",
        machineId: id,
        level: "critical",
        since,
        ...dockerSilent(name),
      };
    });
  }

  function missingMachines(): Alert[] {
    for (const id of seen) {
      if (machines.some((machine) => machine.id === id)) continue;
      seen.delete(id);
      missingSince.delete(id);
    }
    return machines.flatMap(({ id, name, komodoServer, joined }) => {
      if (servers.some((server) => server.name === komodoServer)) {
        seen.add(id);
        missingSince.delete(id);
        return [];
      }
      // It has only just been added, or it joined without being able to run apps.
      if (joined && !seen.has(id)) return [];
      const since = missingSince.get(id) ?? new Date().toISOString();
      missingSince.set(id, since);
      return {
        id: `komodo/missing/${id}`,
        source: "komodo",
        machineId: id,
        level: "warning",
        title: `Komodo doesn't know ${name}`,
        // Komodo leaves out what a user may not see, without an error.
        text:
          servers.length === 0
            ? "It shows no servers at all to SnakeDen. Give the user of the API key the permission Execute for Server in Komodo."
            : joined
              ? "Someone deleted it there, so its apps are missing here. Remove it and add it again."
              : `It has no server called "${komodoServer}". Correct komodo_server in the machine list.`,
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
      apps: new Map([
        ...appsByKomodoId,
        ...apps.map((app) => [app.komodoName, app] as const),
      ]),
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
    /** Whether a machine that has just joined should connect to Komodo any moment. */
    awaitsMachine: () => findArriving().size > 0,
    needAutomation(id: string) {
      if (!automations.some((automation) => automation.id === id))
        throw new Problem("This automation doesn't exist anymore.", 404);
    },
  };
}

type MachineStats = {
  readAt: number;
  /** Every place that shows a disk, as Komodo lists them. */
  mounts?: Types.SingleDiskUsage[];
  disks?: Machine["disks"];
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
function appsDisk(disks: Types.SingleDiskUsage[]) {
  return (
    disks.find(({ mount }) => dockerMounts.includes(mount)) ??
    ["/var/lib/docker", "/var/lib", "/var", "/etc/komodo", "/"]
      .map((path) => disks.find(({ mount }) => mount === path))
      .find((found) => found !== undefined)
  );
}

/** In GiB. Komodo looks at the places one after the other, and something may write meanwhile. */
const sameUse = 0.1;

/** Not a disk in the machine, or only a small part that starts it. Every folder of a ZFS pool is one. */
const otherSystems =
  /^(tmpfs|devtmpfs|ramfs|overlay|squashfs|iso9660|efivarfs|vfat|zfs|nfs.*|cifs|smb.*|9p|virtiofs|autofs|fuse(?!blk).*)$/i;

/** The disk with the apps and then the others, each once although Komodo lists every place that shows it. */
export function listDisks(
  disks: Types.SingleDiskUsage[],
): NonNullable<Machine["disks"]> {
  const main = appsDisk(disks);
  if (!main) return [];
  const found = [main];
  const byPath = disks.toSorted((a, b) => a.mount.length - b.mount.length);
  for (const disk of byPath) {
    const isKnown = found.some(
      ({ used_gb, total_gb }) =>
        total_gb === disk.total_gb &&
        Math.abs(used_gb - disk.used_gb) < sameUse,
    );
    const isDisk = !otherSystems.test(disk.file_system) && disk.total_gb >= 2;
    if (isDisk && !isKnown) found.push(disk);
  }
  return found.map((disk) => ({
    name:
      found.length === 1
        ? "Disk"
        : disk === main
          ? "System disk"
          : (disk.mount.split("/").findLast(Boolean) ?? disk.mount),
    usage: usage(disk.used_gb, disk.total_gb),
  }));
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
export async function inTurns<T>(items: T[], run: (item: T) => Promise<void>) {
  const queue = items.values();
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (const item of queue) await run(item);
    }),
  );
}
