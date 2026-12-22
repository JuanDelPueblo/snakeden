import { useMemo } from "react";
import type { Alert, Connection, DenState, Level } from "@/core/types.ts";
import { lastResult } from "@/web/last-result.ts";
import { useDen } from "@/web/live.ts";
import { appPath, machinePath, poolPath } from "@/web/paths.ts";

/** Something that is wrong now, with the page where a person can do something about it. */
export type FoundProblem = {
  id: string;
  level: Level;
  title: string;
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
  for (const { id, name } of machines) {
    if (!offline.has(id)) continue;
    const alert = offline.get(id);
    found.push({
      id: `offline ${id}`,
      level: alert?.level ?? "critical",
      title: alert?.title ?? `${name} is offline`,
      text: alert?.text ?? "Check its power and network.",
      since: alert?.since,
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
      title: `Couldn't load ${name.charAt(0).toLowerCase()}${name.slice(1)}`,
      text: problem,
      since: answeredAt,
      machineId,
      href: machineId ? machinePath(machineId) : "/settings",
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
          : alert.isAboutStorage
            ? "/storage"
            : machineId && machines.some((one) => one.id === machineId)
              ? machinePath(machineId)
              : "/activity",
    });
  }
  for (const { id, machineId, name, state } of apps) {
    if (state !== "unhealthy" && state !== "partial") continue;
    if (covered.has(id) || offline.has(machineId)) continue;
    others.push({
      id: `app ${id}`,
      level: "warning",
      title:
        state === "partial"
          ? `${name} runs only partly`
          : `${name} isn't healthy`,
      machineId,
      href: appPath(id),
    });
  }
  for (const pool of pools) {
    const { id, machineId, name, condition, problem } = pool;
    if (condition === "healthy") continue;
    if (covered.has(id) || offline.has(machineId)) continue;
    const isUrgent = condition === "failed" || pool.toleratesFailures === 0;
    others.push({
      id: `pool ${id}`,
      level: isUrgent && condition !== "unknown" ? "critical" : "warning",
      title: `${name} has a problem`,
      text: problem,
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
      title: `${name} failed`,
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
      title: `Couldn't read ${name}`,
      text: problem,
      href: "/config",
    });
  }
  return bySeriousness([...found, ...newestFirst(others)]);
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
    ],
  );
}

export function useOutdated(machineId: string): Outdated | undefined {
  const alerts = useDen("alerts");
  const connections = useDen("connections");
  const machines = useDen("machines");
  return findOutdated(machineId, { alerts, connections, machines });
}
