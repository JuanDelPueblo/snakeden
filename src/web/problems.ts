import { useMemo, useSyncExternalStore } from "react";
import { describeChange, lowerFirst, upperFirst } from "@/core/change-words.ts";
import type {
  Alert,
  App,
  Connection,
  DenState,
  Level,
  Pool,
} from "@/core/types.ts";
import { fullDisk } from "@/features/notifications/shared.ts";
import { serviceLabel } from "@/web/apps.ts";
import { lastResult } from "@/web/last-result.ts";
import { readDen, subscribe, useDen } from "@/web/live.ts";
import { appPath, machinePath, poolPath, targetPath } from "@/web/paths.ts";

/** Something that is wrong now, with the page where a person can do something about it. */
export type FoundProblem = {
  id: string;
  level: Level;
  /** Enough to know what is wrong, because most lists show nothing else. */
  title: string;
  /** What the title leaves out, such as the reason or what to do. */
  text?: string;
  /** ISO date */
  since?: string;
  machineId?: string;
  href: string;
};

/**
 * Everything that is wrong, most serious first. One cause gives one entry: an offline machine takes
 * the place of all that follows from it, and an alert takes the place of the state it is about.
 */
export function findProblems({
  alerts = [],
  apps = [],
  automations = [],
  configSources = [],
  connections = [],
  machines = [],
  operations = [],
  pools = [],
  notifications,
}: Partial<DenState>): FoundProblem[] {
  const offline = new Map(
    machines
      .filter(({ online }) => online === false)
      .map(({ id }) => [id, offlineAlert(alerts, id)]),
  );
  /** Nobody can fix a disk in a machine that is off, but it stays true that the disk has failed. */
  const isOlder = ({ machineId = "", level, since, isAboutStorage }: Alert) => {
    const wentOffline = offline.get(machineId)?.since;
    return (
      isAboutStorage &&
      level === "critical" &&
      !!wentOffline &&
      since < wentOffline
    );
  };

  // What takes the place of other entries comes first.
  const found: FoundProblem[] = [];
  /** Someone wanted these to go away for a moment. If it takes too long, the change says so. */
  const restarting = new Set(
    operations
      .filter(
        ({ status, action, target }) =>
          status === "running" &&
          action === "restart" &&
          target.kind === "machine",
      )
      .map(({ target }) => target.id),
  );
  /** The program that starts apps there is just being updated, and the apps go on. */
  const isReplaced = (machineId?: string) =>
    operations.some(
      ({ status, action, target }) =>
        status === "running" &&
        action === "update-periphery" &&
        target.id === machineId,
    );
  for (const { id, name } of machines) {
    if (!offline.has(id) || restarting.has(id)) continue;
    found.push({
      id: `offline ${id}`,
      level: "critical",
      title: `${name} is offline`,
      since: offline.get(id)?.since,
      machineId: id,
      href: machinePath(id),
    });
  }
  for (const connection of connections) {
    if (connection.state !== "failed") continue;
    const machineId = machineOf(connection);
    if (machineId && offline.has(machineId)) continue;
    const { id, name, problem, answeredAt } = connection;
    found.push({
      id: `connection ${id}`,
      level: "warning",
      title: `Couldn't load ${lowerFirst(name)}`,
      text: problem,
      since: answeredAt,
      machineId,
      href: machineId ? machinePath(machineId) : "/settings",
    });
  }

  /** Such a machine shows its disks and file systems on its own page. */
  const hasOwnDisks = (machineId?: string) =>
    machines.some(({ id, system }) => id === machineId && system);
  if (notifications?.diskIsFull) {
    found.push({
      id: "full disk",
      level: "critical",
      ...fullDisk,
      href: "/activity",
    });
  }

  const others: FoundProblem[] = [];
  /** The apps and pools that already have an entry. */
  const covered = new Set<string>();
  for (const alert of bySeriousness(alerts)) {
    const { id, machineId, level, title, text, since } = alert;
    if (level === "info") continue;
    if (machineId && offline.has(machineId)) {
      if (alert.offline || !isOlder(alert)) continue;
    }
    // The system with its apps needs a moment to notice that it's back.
    if (
      alert.offline &&
      (restarting.has(machineId ?? "") || isReplaced(machineId))
    ) {
      continue;
    }
    const app = apps.find((one) => one.id === alert.appId);
    const pool = pools.find((one) => one.id === alert.poolId);
    const subject = app?.id ?? pool?.id;
    if (subject) {
      if (covered.has(subject)) continue;
      covered.add(subject);
    }
    others.push({
      id: `alert ${id}`,
      level,
      title,
      text,
      since,
      machineId,
      href: app
        ? appPath(app.id)
        : pool
          ? poolPath(pool.id)
          : alert.isAboutStorage && !hasOwnDisks(machineId)
            ? "/storage"
            : machineId && machines.some((one) => one.id === machineId)
              ? machinePath(machineId)
              : "/activity",
    });
  }
  for (const app of apps) {
    const { id, machineId, state } = app;
    if (state !== "unhealthy" && state !== "partial") continue;
    if (covered.has(id) || offline.has(machineId)) continue;
    // Apps come back one part after the other.
    if (restarting.has(machineId)) continue;
    others.push({
      id: `app ${id}`,
      level: "warning",
      title: titleOfTrouble(app),
      machineId,
      href: appPath(id),
    });
  }
  for (const pool of pools) {
    const { id, machineId, name, problem, advice } = pool;
    const level = poolLevel(pool);
    if (!level || covered.has(id) || offline.has(machineId)) continue;
    others.push({
      id: `pool ${id}`,
      level,
      title: problem ?? `Pool ${name} has a problem`,
      text: advice,
      machineId,
      href: poolPath(id),
    });
  }
  for (const automation of automations) {
    const { id, name, running } = automation;
    const result = lastResult(automation, operations);
    if (running || !result || result.succeeded) continue;
    others.push({
      id: `automation ${id}`,
      level: "warning",
      title: `Automation "${name}" failed`,
      text: result.problem,
      since: result.at,
      href: "/automations",
    });
  }
  for (const { id, name, problem } of configSources) {
    if (!problem) continue;
    others.push({
      id: `config ${id}`,
      level: "warning",
      title: `Couldn't load ${name}`,
      text: problem,
      href: "/config",
    });
  }
  for (const operation of operations) {
    // While it still runs, this says that it takes too long.
    if (operation.status !== "running" || !operation.problem) continue;
    others.push({
      id: `operation ${operation.id}`,
      level: "warning",
      title: `${describeChange(operation)} is taking longer than usual`,
      since: operation.startedAt,
      href: targetPath(operation.target),
    });
  }
  return bySeriousness([...found, ...newestFirst(others)]);
}

/** For example "2 problems need attention". */
export function countProblems(count: number): string {
  return count === 1
    ? "1 problem needs attention"
    : `${count} problems need attention`;
}

/** The parts of an app that cause its trouble. Empty when it has only one, or when nobody can tell. */
function partsInTrouble(app: App): string[] {
  const bad = app.state === "partial" ? "stopped" : "unhealthy";
  if (app.services.length < 2) return [];
  return app.services
    .filter(({ state }) => state === bad)
    .map(({ name }) => serviceLabel(app, name));
}

/** For example "Prowlarr in Media is stopped" or "Paperless-ngx isn't healthy". */
function titleOfTrouble(app: App): string {
  const parts = partsInTrouble(app);
  const { name } = app;
  // The part that an app is named after says no more than the app.
  const [only] = parts.length === 1 ? parts : [];
  if (app.state === "partial") {
    if (parts.length === 0) return `${name} is only partly running`;
    return only
      ? `${upperFirst(only)} in ${name} is stopped`
      : `${parts.length} parts of ${name} are stopped`;
  }
  return only && only.toLowerCase() !== name.toLowerCase()
    ? `${upperFirst(only)} in ${name} isn't healthy`
    : `${name} isn't healthy`;
}

/** How serious the condition of a pool is. Undefined when all is well. */
export function poolLevel({
  condition,
  toleratesFailures,
}: Pool): Level | undefined {
  if (condition === "healthy") return undefined;
  const isUrgent =
    condition === "failed" ||
    (condition === "degraded" && toleratesFailures === 0);
  return isUrgent ? "critical" : "warning";
}

export type Outdated = {
  reason: "offline" | "unreachable";
  /** When the storage and the VMs were last seen, as an ISO date. */
  seenAt?: string;
  problem?: string;
};

/** Set when the storage and VMs of a machine are shown as they were, because nothing reads them now. */
export function findOutdated(
  machineId: string,
  { alerts = [], connections = [], machines = [] }: Partial<DenState>,
): Outdated | undefined {
  const connection = connections.find((one) => machineOf(one) === machineId);
  const failed = connection?.state === "failed" ? connection : undefined;
  if (machines.find(({ id }) => id === machineId)?.online === false) {
    const seenAt = failed?.answeredAt ?? offlineAlert(alerts, machineId)?.since;
    return { reason: "offline", seenAt };
  }
  return (
    failed && {
      reason: "unreachable",
      seenAt: failed.answeredAt,
      problem: failed.problem,
    }
  );
}

/** The apps, the automations and the config all come from one of these. */
const appsSystems = ["komodo", "sample-apps"];

/** Set when the apps, the automations and the config are shown as they were, for the same reason. */
export function findAppsOutdated(
  connections: Connection[] = [],
): Outdated | undefined {
  const failed = connections.find(
    ({ id, state }) => appsSystems.includes(id) && state === "failed",
  );
  return (
    failed && {
      reason: "unreachable",
      seenAt: failed.answeredAt,
      problem: failed.problem,
    }
  );
}

/** Storage drivers have ids such as "truenas:home-server". */
function machineOf({ id }: Connection): string | undefined {
  return id.split(":")[1];
}

function offlineAlert(alerts: Alert[], machineId: string) {
  return alerts.find((one) => one.offline && one.machineId === machineId);
}

const order: Record<Level, number> = { critical: 0, warning: 1, info: 2 };

function bySeriousness<T extends { level: Level }>(list: T[]): T[] {
  return list.toSorted((a, b) => order[a.level] - order[b.level]);
}

function newestFirst(list: FoundProblem[]): FoundProblem[] {
  return list.toSorted((a, b) => (b.since ?? "").localeCompare(a.since ?? ""));
}

export function useProblems(): FoundProblem[] {
  const alerts = useDen("alerts");
  const apps = useDen("apps");
  const automations = useDen("automations");
  const configSources = useDen("configSources");
  const connections = useDen("connections");
  const machines = useDen("machines");
  const operations = useDen("operations");
  const pools = useDen("pools");
  const notifications = useDen("notifications");
  return useMemo(
    () =>
      findProblems({
        alerts,
        apps,
        automations,
        configSources,
        connections,
        machines,
        operations,
        pools,
        notifications,
      }),
    [
      alerts,
      apps,
      automations,
      configSources,
      connections,
      machines,
      operations,
      pools,
      notifications,
    ],
  );
}

export function useAppsOutdated(): Outdated | undefined {
  return findAppsOutdated(useDen("connections"));
}

/** For a row in a long list, which is drawn again only when this answer changes. */
export function useAreAppsOutdated(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => findAppsOutdated(readDen().connections) !== undefined,
  );
}

export function useOutdated(machineId: string): Outdated | undefined {
  const alerts = useDen("alerts");
  const connections = useDen("connections");
  const machines = useDen("machines");
  return findOutdated(machineId, { alerts, connections, machines });
}
