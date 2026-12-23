import type { MachineSystem, Pool } from "../../core/types.ts";
import type { AppsState, Report } from "../../agent/protocol.ts";

const earliest = Date.UTC(2000, 0);

/**
 * Moves all dates from the clock of the machine to that of the den, and leaves out what can't be true.
 * Every date in a report is about the past.
 */
export function tidy(report: Report, clockMs: number): Report {
  const now = Date.now();
  const move = (date: string) =>
    new Date(
      Math.min(now, Math.max(earliest, Date.parse(date) + clockMs)),
    ).toISOString();
  const maybe = (date: string | undefined) => date && move(date);
  return {
    ...report,
    now: move(report.now),
    startedAt: move(report.startedAt),
    restartNeededSince: maybe(report.restartNeededSince),
    disks: unique(report.disks, ({ id }) => id).map((disk) => ({
      ...disk,
      selfTest: disk.selfTest && {
        ...disk.selfTest,
        at: maybe(disk.selfTest.at),
      },
    })),
    fileSystems: unique(report.fileSystems, ({ path }) => path).map((one) => ({
      ...one,
      usage: possible(one.usage),
    })),
    pools: unique(report.pools, ({ name }) => name).map((pool) => ({
      ...pool,
      usage: possible(pool.usage),
      checkedAt: pool.checkedAt === null ? null : maybe(pool.checkedAt),
    })),
    updates: report.updates && {
      ...report.updates,
      checkedAt: maybe(report.updates.checkedAt),
    },
  };
}

function unique<T>(list: T[], keyOf: (one: T) => string): T[] {
  return [...new Map(list.toReversed().map((one) => [keyOf(one), one]))]
    .map(([, one]) => one)
    .reverse();
}

/** The same for the apps. The dates of automations that come next are about the future. */
export function tidyApps(state: AppsState): AppsState {
  const now = Date.now();
  const clockMs = now - Date.parse(state.now);
  // The way of a message takes a moment, and that alone must not move every date.
  const byMs = Math.abs(clockMs) > 5000 ? clockMs : 0;
  const move = (date: string) =>
    new Date(
      Math.min(now, Math.max(earliest, Date.parse(date) + byMs)),
    ).toISOString();
  const moveIn = <T extends { at: string }>(one: T): T => ({
    ...one,
    at: move(one.at),
  });
  return {
    ...state,
    checkedAt: state.checkedAt && move(state.checkedAt),
    nextRuns: state.nextRuns.map((one) => ({
      ...one,
      at: new Date(Date.parse(one.at) + byMs).toISOString(),
    })),
    apps: unique(state.apps, ({ id }) => id).map((app) => ({
      ...app,
      services: unique(app.services, ({ name }) => name),
      deployed: app.deployed && moveIn(app.deployed),
      snapshots: unique(app.snapshots, ({ id }) => id).map(moveIn),
      data: app.data && {
        ...app.data,
        measuredAt: move(app.data.measuredAt),
      },
      changes: app.changes && {
        ...app.changes,
        failedBefore:
          app.changes.failedBefore && moveIn(app.changes.failedBefore),
      },
      history: app.history.map((one) => ({
        ...one,
        startedAt: move(one.startedAt),
        endedAt: move(one.endedAt),
      })),
    })),
  };
}

const possible = ({ usedBytes, totalBytes }: Pool["usage"]) => ({
  usedBytes: Math.min(usedBytes, totalBytes),
  totalBytes,
});

export function systemOf(
  report: Report,
  extra: Pick<MachineSystem, "agentUpdate" | "problem">,
): MachineSystem {
  const { bootId, fileSystems, updates, restartNeededSince, previous } = report;
  return {
    name: report.system,
    bootId,
    disks: report.disks.map(({ hottestC: _, ...disk }) => disk),
    fileSystems,
    updates,
    restartNeededSince,
    previous,
    ...extra,
  };
}

export const poolsOf = (machineId: string, { pools }: Report): Pool[] =>
  pools.map((pool) => ({
    ...pool,
    id: `${machineId}/${pool.name}`,
    machineId,
  }));
