import { poolProblem } from "@/core/pool-problem.ts";
import { describeChange, upperFirst } from "@/core/change-words.ts";
import { lostTitle } from "@/core/connection-list.ts";
import type {
  Alert,
  App,
  Connection,
  DenState,
  Level,
  Pool,
} from "@/core/types.ts";
import { fullDisk, lostHome } from "@/features/notifications/shared.ts";
import { serviceLabel } from "@/web/apps.ts";
import { lastResult } from "@/web/last-result.ts";
import {
  appPath,
  backupsPath,
  configPath,
  connectionPath,
  diskPath,
  machinePartPath,
  machinePath,
  poolPath,
  shareAnchor,
  snapshotAnchor,
  storagePath,
  targetPath,
  vmPath,
} from "@/web/paths.ts";

/** Something that is wrong now, with the page where a person can do something about it. */
export type FoundProblem = {
  id: string;
  level: Level;
  /** Enough to know what is wrong, because lists show nothing else. */
  title: string;
  onBattery?: true;
  /** What the title leaves out. The page behind the link shows it too. Only the command line uses this one. */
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
  dens,
  machines = [],
  operations = [],
  pools = [],
  vms = [],
  notifications,
}: Partial<DenState>): FoundProblem[] {
  const offline = new Map(
    machines
      .filter(({ online }) => online === false)
      .map(({ id, offlineSince }) => [id, offlineSince]),
  );
  /** Nobody can fix a disk in a machine that is off, but it stays true that the disk has failed. */
  const isOlder = ({ machineId = "", level, since, isAboutStorage }: Alert) => {
    const wentOffline = offline.get(machineId);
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
  for (const { id, name } of machines) {
    if (!offline.has(id) || restarting.has(id)) continue;
    found.push({
      id: `offline ${id}`,
      level: "critical",
      title: `${name} is offline`,
      since: offline.get(id),
      machineId: id,
      href: machinePath(id),
    });
  }
  for (const connection of connections) {
    if (connection.state !== "failed") continue;
    const machineId = machineOf(connection);
    if (machineId && offline.has(machineId)) continue;
    const { id, purpose, problem, answeredAt } = connection;
    found.push({
      id: `connection ${id}`,
      level: "warning",
      title: lostTitle(connection),
      text: problem,
      since: answeredAt,
      machineId,
      href: machineId
        ? machinePartPath(machineId, "system")
        : purpose === undefined
          ? "/settings"
          : connectionPath(id),
    });
  }

  const { home, ownMachine } = dens?.role === "main" ? dens : {};
  if (home?.addAgain === "login-changed") {
    found.push({
      ...{ id: "home den", level: "warning", ...lostHome },
      machineId: home.machineId,
      href: machinePartPath(home.machineId, "home-den"),
    });
  }

  if (notifications?.diskIsFull) {
    found.push({
      id: "full disk",
      level: "critical",
      title: fullDisk.title,
      href: ownMachine ? machinePartPath(ownMachine, "in-use") : "/settings",
    });
  }

  const others: FoundProblem[] = [];
  /** The apps and pools that already have an entry. */
  const covered = new Set<string>();
  for (const alert of bySeriousness(alerts)) {
    const { id, machineId, level, title, text, since } = alert;
    if (level === "info") continue;
    if (machineId && offline.has(machineId) && !isOlder(alert)) continue;
    const app = apps.find((one) => one.id === alert.appId);
    const pool = pools.find((one) => one.id === alert.poolId);
    const vm = vms.find((one) => one.id === alert.vmId);
    const machine = machines.find((one) => one.id === machineId);
    const service = connections.find(
      (one) => one.id === alert.source && one.purpose !== undefined,
    );
    const folder = alert.shareId
      ? shareAnchor(alert.shareId)
      : alert.snapshotId
        ? snapshotAnchor(alert.snapshotId)
        : undefined;
    const subject = app?.id ?? pool?.id;
    if (subject) {
      if (covered.has(subject)) continue;
      covered.add(subject);
    }
    others.push({
      id: `alert ${id}`,
      ...(alert.part === "ups" &&
        machine?.ups?.power === "battery" && { onBattery: true }),
      level,
      title,
      text,
      since,
      machineId,
      href:
        app && !(machine && alert.part)
          ? appPath(app.id)
          : pool
            ? poolPath(pool.id)
            : vm
              ? vmPath(vm.id)
              : alert.isAboutBackups
                ? backupsPath
                : alert.isAboutGit
                  ? configPath
                  : alert.isAboutStorage && !alert.diskId
                    ? machine && folder
                      ? storagePath(machine.id, folder)
                      : "/storage"
                    : machine
                      ? alert.diskId
                        ? diskPath(machine.id, alert.diskId)
                        : machinePartPath(machine.id, alert.part ?? "system")
                      : service
                        ? connectionPath(service.id)
                        : "/settings",
    });
  }
  /** Their parts stop and start one after the other, and the change says how it ends. */
  const changing = new Set(
    operations
      .filter(
        ({ status, target }) => status === "running" && target.kind === "app",
      )
      .map(({ target }) => target.id),
  );
  for (const app of apps) {
    const { id, machineId, state } = app;
    if (state !== "unhealthy" && state !== "partial") continue;
    if (changing.has(id)) continue;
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
    const { id, machineId, advice } = pool;
    const level = poolLevel(pool);
    if (!level || covered.has(id) || offline.has(machineId)) continue;
    others.push({
      id: `pool ${id}`,
      level,
      title: poolProblem(
        pool,
        machines.find((one) => one.id === machineId)?.name ?? machineId,
      ),
      text: advice,
      machineId,
      href: poolPath(id),
    });
  }
  for (const automation of automations) {
    const { id, name, running } = automation;
    const result = lastResult(automation, operations);
    if (running || !result || result.succeeded || result.stopped) continue;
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
      href: configPath,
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
  { connections = [], machines = [] }: Partial<DenState>,
): Outdated | undefined {
  const connection = connections.find((one) => machineOf(one) === machineId);
  const failed = connection?.state === "failed" ? connection : undefined;
  const machine = machines.find(({ id }) => id === machineId);
  if (machine?.online === false) {
    const seenAt = failed?.answeredAt ?? machine.offlineSince;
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

/** The apps, the automations and the config come from here. No other system has any yet. */
const appsSystem = "sample-apps";

/** Set when the apps, the automations and the config are shown as they were, for the same reason. */
export function findAppsOutdated(
  connections: Connection[] = [],
): Outdated | undefined {
  const failed = connections.find(
    ({ id, state }) => id === appsSystem && state === "failed",
  );
  return (
    failed && {
      reason: "unreachable",
      seenAt: failed.answeredAt,
      problem: failed.problem,
    }
  );
}

/**
 * The machines that haven't said anything since the den has started. Nobody can tell yet what they have,
 * so an empty list isn't the truth.
 */
export const findSilent = (connections: Connection[] = []): Connection[] =>
  connections.filter(
    ({ id, answeredAt }) => id.startsWith("agent:") && !answeredAt,
  );

/** What reads a machine has an id such as "agent:home-server". */
function machineOf({ id }: Connection): string | undefined {
  return id.split(":")[1];
}

const order: Record<Level, number> = { critical: 0, warning: 1, info: 2 };

function bySeriousness<T extends { level: Level }>(list: T[]): T[] {
  return list.toSorted((a, b) => order[a.level] - order[b.level]);
}

function newestFirst(list: FoundProblem[]): FoundProblem[] {
  return list.toSorted((a, b) => (b.since ?? "").localeCompare(a.since ?? ""));
}
