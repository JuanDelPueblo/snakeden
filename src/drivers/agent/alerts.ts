import { Problem } from "../../core/drivers.ts";
import type {
  Alert,
  Level,
  MachineSystem,
  Pool,
  Usage,
} from "../../core/types.ts";
import { aboutBackups } from "./backups.ts";
import type {
  BackupsState,
  DiskReport,
  OwnState,
  Report,
  ReportedApp,
} from "../../agent/protocol.ts";
import { aboutMachine, type Found } from "./own-alerts.ts";
import { poolProblem } from "../../core/pool-problem.ts";
import { aboutUpdates } from "./system-alerts.ts";

const gigabyte = 1e9;
const restartWaitsMs = 7 * 24 * 60 * 60 * 1000;
/** Some apps refuse a sign-in when the clocks differ by more than this. */
const clockMinutes = 5;
const mostAlerts = 20;
/** Each alert that is new or gets worse can ring a phone. A machine in wrong hands could make them up. */
const mostNews = 40;
const newsMs = 60 * 60 * 1000;
const order: Record<Level, number> = { critical: 0, warning: 1, info: 2 };

/**
 * Finds what is wrong in the reports of one machine. It remembers what was wrong before, so that a value
 * at the edge doesn't make an alert come and go.
 */
export function alertsOf(
  source: string,
  machine: { id: string; name: string; readonly clockOffMs?: number },
  /** In milliseconds. Unlike a clock, nobody can set it back. */
  uptime = () => performance.now(),
): (
  report: Report,
  pools: Pool[],
  isCopied: boolean,
  apps?: ReportedApp[],
  own?: OwnState,
  backups?: BackupsState,
  /** What is wrong in Git. */
  inGit?: Found[],
) => Alert[] {
  let before = new Map<string, { level: Level; since: string }>();
  /** The alerts that the den shows, by key. */
  let shown = new Map<string, Level>();
  /** When there was news in the last hour. */
  let news: number[] = [];
  let tooManySince: string | undefined;

  /** Holds back what is new or worse when there was too much of that. */
  function limited(found: Found[]): Found[] {
    const now = uptime();
    news = news.filter((at) => now - at < newsMs);
    const kept = found.flatMap((one) => {
      const level = shown.get(one.key);
      if (level && order[one.level] >= order[level]) return one;
      if (news.length < mostNews) {
        news.push(now);
        return one;
      }
      return level ? { ...one, level } : [];
    });
    shown = new Map(kept.map(({ key, level }) => [key, level]));
    if (news.length < mostNews) {
      tooManySince = undefined;
      return kept;
    }
    tooManySince ??= new Date().toISOString();
    const { name } = machine;
    return [
      ...kept,
      {
        key: "many",
        level: "warning",
        title: `${name} reports more problems than SnakeDen shows`,
        since: tooManySince,
      },
    ];
  }

  return (
    ...[report, pools, isCopied, apps = [], own, backups, inGit = []]
  ) => {
    const now = new Date();
    const levelBefore = (key: string) => before.get(key)?.level;
    const { name } = machine;
    const found: Found[] = [];

    if (isCopied) {
      found.push({
        key: "copied",
        level: "warning",
        title: copiedTitle(name),
        text: copiedAdvice,
      });
    }
    if (report.memoryErrors) {
      const count = report.memoryErrors;
      found.push({
        key: "memory",
        level: "critical",
        title: `The memory of ${name} has errors`,
        text: `${count === 1 ? "1 error" : `${count} errors`} couldn't be corrected, so data can get damaged.`,
      });
    }
    const minutes = Math.round(Math.abs(machine.clockOffMs ?? 0) / 60_000);
    if (minutes > clockMinutes) {
      found.push({
        key: "clock",
        level: "warning",
        title: `The clock of ${name} is ${lengthOf(minutes)} ${machine.clockOffMs! > 0 ? "behind" : "ahead"}`,
      });
    }
    for (const disk of report.disks) {
      if (disk.condition === "failing") {
        // Its pool doesn't use it anymore.
        const isLost = pools.some(({ disks }) =>
          disks.some(
            ({ name, condition }) =>
              name === disk.name && condition === "failed",
          ),
        );
        found.push({
          key: `failing/${disk.id}`,
          level: "critical",
          isAboutStorage: true,
          diskId: disk.id,
          title: `Disk ${disk.name} in ${name} ${isLost ? "has failed" : "is failing"}`,
          ...(disk.problem && { text: disk.problem }),
        });
      }
      const key = `hot/${disk.id}`;
      const level = heatLevel(disk, levelBefore(key));
      if (level) {
        found.push({
          key,
          level,
          diskId: disk.id,
          title: `Disk ${disk.name} in ${name} is too hot`,
        });
      }
    }
    for (const { path, usage, readOnly } of ownSpaces(report)) {
      const key = `full/${path}`;
      const level = readOnly ? undefined : spaceLevel(usage, levelBefore(key));
      if (level) {
        found.push({
          key,
          level,
          title:
            path === "/"
              ? `${name} is almost out of space`
              : `${path} on ${name} is almost full`,
          part: "in-use",
        });
      }
    }
    const since = report.restartNeededSince;
    if (since && now.getTime() - Date.parse(since) >= restartWaitsMs) {
      found.push({
        key: "restart",
        level: "warning",
        title: `${name} needs a restart for its update`,
        since,
      });
    }
    found.push(...aboutUpdates(name, report, now));
    for (const pool of pools) {
      const key = `pool-full/${pool.name}`;
      const level = poolSpaceLevel(pool.usage, levelBefore(key));
      if (level) {
        found.push({
          ...{ key, level, isAboutStorage: true, poolId: pool.id },
          title: `Pool ${pool.name} on ${name} is almost full`,
        });
      }
      if (pool.condition === "healthy") continue;
      const isUrgent =
        pool.condition === "failed" ||
        (pool.condition === "degraded" && pool.toleratesFailures === 0);
      found.push({
        key: `pool/${pool.name}`,
        level: isUrgent ? "critical" : "warning",
        isAboutStorage: true,
        poolId: pool.id,
        title: poolProblem(pool, name),
        text: pool.advice,
      });
    }

    found.push(...aboutApps(machine, apps));
    if (own) found.push(...aboutMachine(machine, own, report, pools, now));
    if (backups) found.push(...aboutBackups(machine, backups));

    // `since` belongs to the problem, also when it gets worse.
    const known = before;
    const sinceOf = ({ key, since }: Found) =>
      since ?? known.get(key)?.since ?? now.toISOString();
    before = new Map(
      [...found, ...inGit].map((one) => [
        one.key,
        { level: one.level, since: sinceOf(one) },
      ]),
    );
    const worst = found
      .toSorted((a, b) => order[a.level] - order[b.level])
      .slice(0, mostAlerts);
    // At the end, and besides the limit, so that they never take the place of something else.
    return limited([...worst, ...inGit]).map(({ key, ...alert }) => ({
      ...alert,
      id: `${source}/${key}`,
      source,
      machineId: machine.id,
      since: alert.since ?? before.get(key)!.since,
    }));
  };
}

/** For example "7 minutes" or "3 days". */
function lengthOf(minutes: number): string {
  if (minutes < 120) return `${minutes} minutes`;
  const hours = Math.round(minutes / 60);
  return hours < 48 ? `${hours} hours` : `${Math.round(hours / 24)} days`;
}

const noDocker = "Docker doesn't answer on this machine.";

/** Nothing is wrong with an app that somebody has stopped, or that is just being changed. */
function aboutApps(
  { id: machineId, name: machine }: { id: string; name: string },
  apps: ReportedApp[],
): Found[] {
  if (apps.some(({ problem }) => problem === noDocker)) {
    return [
      {
        key: "docker",
        level: "critical",
        title: `Docker isn't running on ${machine}`,
      },
    ];
  }
  return apps.flatMap(({ id, about, state, stopped, busy, problem }) => {
    if (busy) return [];
    const shared = {
      ...{ key: `app/${id}`, level: "warning" as const },
      appId: `${machineId}/${id}`,
    };
    const { name } = about;
    if (problem) {
      const [, path] = /^Nothing is mounted at (\S+),/.exec(problem) ?? [];
      const title = path
        ? `${name} can't start, because ${path} isn't there`
        : // One that runs only has a problem when a change could be neither finished nor taken back.
          (troubles[state]?.(name) ??
          `The last change of ${name} didn't finish`);
      return { ...shared, title, text: problem };
    }
    const title = stopped ? undefined : troubles[state]?.(name);
    return title && state !== "unknown" ? { ...shared, title } : [];
  });
}

const troubles: Partial<
  Record<ReportedApp["state"], (name: string) => string>
> = {
  stopped: (name) => `${name} is down`,
  partial: (name) => `${name} is only partly running`,
  unhealthy: (name) => `${name} isn't healthy`,
  unknown: (name) => `The state of ${name} is unknown`,
};

/** The level of the alert about each file system, so that its bar has the same colour. */
export function withLevels(
  { fileSystems }: Report,
  alerts: Alert[],
): MachineSystem["fileSystems"] {
  const levels = new Map(
    fileSystems.flatMap((one) => {
      const found = alerts.find(({ id }) => id.endsWith(`/full/${one.path}`));
      return found ? [[spaceOf(one), found.level] as const] : [];
    }),
  );
  return fileSystems.map((one) => ({
    ...one,
    level: one.readOnly ? undefined : levels.get(spaceOf(one)),
  }));
}

export const copiedTitle = (name: string) =>
  `Two copies of ${name} are running`;
export const copiedProblem = (name: string) =>
  `Nothing can be changed while two copies of ${name} are running.`;
export const copiedAdvice = "Add the copy as a new machine, with another name.";
/** Two machines with one key answer in turns, so nobody knows which one a change would reach. */
export function requireSingle({
  isCopied,
  name,
}: {
  isCopied: boolean;
  name: string;
}): void {
  if (isCopied) {
    throw new Problem(`${copiedProblem(name)} ${copiedAdvice}`, 409);
  }
}

function heatLevel(
  { temperatureC, hottestC, kind }: DiskReport,
  before: Level | undefined,
): Level | undefined {
  if (temperatureC === undefined) return undefined;
  // Some disks answer with 0 when they don't know it.
  const isKnown = hottestC !== undefined && hottestC >= 40;
  const limit = isKnown ? hottestC : kind === "hdd" ? 55 : 70;
  const isAbove = (value: number, wasAbove: boolean) =>
    temperatureC > (wasAbove ? value - 5 : value);
  if (isAbove(limit + 10, before === "critical")) return "critical";
  return isAbove(limit, before !== undefined) ? "warning" : undefined;
}

/** Folders that share the space of one disk or pool all show the same numbers, and count once. */
function ownSpaces({ fileSystems }: Report): Report["fileSystems"] {
  const spaces = new Map<string, Report["fileSystems"][number]>();
  for (const one of fileSystems.toSorted(
    (a, b) => a.path.length - b.path.length,
  )) {
    const key = spaceOf(one);
    if (!spaces.has(key)) spaces.set(key, one);
  }
  return [...spaces.values()];
}

// Two different drives can report identical usage. Older agents send only the totals.
const spaceOf = ({
  device,
  fsType,
  path,
  usage,
}: Report["fileSystems"][number]) =>
  device ?? (fsType ? path : `${usage.usedBytes} ${usage.totalBytes}`);

function spaceLevel(
  { usedBytes, totalBytes }: Usage,
  before: Level | undefined,
): Level | undefined {
  if (totalBytes === 0) return undefined;
  const free = totalBytes - usedBytes;
  const isBelow = (part: number, gigabytes: number, wasBelow: boolean) => {
    const room = wasBelow ? 1.2 : 1;
    return (
      free < part * room * totalBytes && free < gigabytes * room * gigabyte
    );
  };
  if (isBelow(0.05, 10, before === "critical")) return "critical";
  return isBelow(0.1, 50, before !== undefined) ? "warning" : undefined;
}

/** ZFS gets slow long before a pool is full, and can't even delete anything when it is. */
function poolSpaceLevel(
  { usedBytes, totalBytes }: Usage,
  before: Level | undefined,
): Level | undefined {
  if (totalBytes === 0) return undefined;
  const isAbove = (part: number, wasAbove: boolean) =>
    usedBytes > (wasAbove ? part - 0.02 : part) * totalBytes;
  if (isAbove(0.96, before === "critical")) return "critical";
  return isAbove(0.9, before !== undefined) ? "warning" : undefined;
}
