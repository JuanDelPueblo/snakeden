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
        title: `${name} keeps reporting new problems`,
        text: "Check the machine. Not all of them are shown.",
        since: tooManySince,
      },
    ];
  }

  return (report, pools, isCopied, apps = [], own, backups) => {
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
        text: `It couldn't correct ${count === 1 ? "one of them" : `${count} of them`}, so data can get damaged. Test the memory, and replace the part that is broken.`,
      });
    }
    const minutes = Math.round(Math.abs(machine.clockOffMs ?? 0) / 60_000);
    if (minutes > clockMinutes) {
      found.push({
        key: "clock",
        level: "warning",
        title: `The clock of ${name} is wrong`,
        text: `It's ${minutes} minutes ${machine.clockOffMs! > 0 ? "behind" : "ahead of"} the one of SnakeDen, so schedules run at the wrong time. Check that the machine can reach a time server.`,
      });
    }
    for (const disk of report.disks) {
      if (disk.condition === "failing") {
        // The alert about the pool says the same then, and in the same words.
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
          text: [
            disk.problem,
            isLost ? "Replace it." : "Copy its data and replace it.",
          ]
            .filter(Boolean)
            .join(" "),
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
          text: "Make sure that the fans run and air gets to it.",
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
          text: "Delete what you don't need there.",
        });
      }
    }
    const since = report.restartNeededSince;
    if (since && now.getTime() - Date.parse(since) >= restartWaitsMs) {
      found.push({
        key: "restart",
        level: "warning",
        title: `${name} needs a restart`,
        text: "Its update only takes effect after that.",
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
          text: "Delete what you don't need there.",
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
        title: pool.problem ?? `Pool ${pool.name} has a problem`,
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
      found.map((one) => [one.key, { level: one.level, since: sinceOf(one) }]),
    );
    const worst = found
      .toSorted((a, b) => order[a.level] - order[b.level])
      .slice(0, mostAlerts);
    return limited(worst).map(({ key, ...alert }) => ({
      ...alert,
      id: `${source}/${key}`,
      source,
      machineId: machine.id,
      since: alert.since ?? before.get(key)!.since,
    }));
  };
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
        title: `Docker doesn't run on ${machine}`,
        text: "None of its apps can run without it. Restart the machine.",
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
        : `${name} needs a look`;
      return { ...shared, title, text: problem };
    }
    if (stopped) return [];
    switch (state) {
      case "stopped":
        return { ...shared, title: `${name} is down` };
      case "partial":
        return { ...shared, title: `${name} is only partly running` };
      case "unhealthy":
        return { ...shared, title: `${name} isn't healthy` };
      default:
        return [];
    }
  });
}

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

const spaceOf = ({ usage }: Report["fileSystems"][number]) =>
  `${usage.usedBytes} ${usage.totalBytes}`;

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
