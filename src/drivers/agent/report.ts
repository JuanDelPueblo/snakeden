import type { MachineSystem, Pool } from "../../core/types.ts";
import type { AppsState, OwnState, Report } from "../../agent/protocol.ts";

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

/** `move` is for dates of the past, and `moveNext` for those of what comes next. */
function clockOf(date: string) {
  const now = Date.now();
  const clockMs = now - Date.parse(date);
  // The way of a message takes a moment, and that alone must not move every date.
  const byMs = Math.abs(clockMs) > 5000 ? clockMs : 0;
  return {
    move: (date: string) =>
      new Date(
        Math.min(now, Math.max(earliest, Date.parse(date) + byMs)),
      ).toISOString(),
    moveNext: (date: string) => new Date(Date.parse(date) + byMs).toISOString(),
  };
}

/** The same for what the machine says about itself. */
export function tidyOwn(state: OwnState): OwnState {
  const { look, failed, ups } = state;
  const { move, moveNext } = clockOf(state.now);
  return {
    ...state,
    look: look && { ...look, at: move(look.at) },
    failed: failed && { ...failed, at: move(failed.at) },
    ups: ups && { ...ups, since: ups.since && move(ups.since) },
    missingPools: unique(state.missingPools, (name) => name),
    shares: unique(state.shares, ({ name }) => name),
    exports: unique(state.exports, exportId),
    snapshots: unique(state.snapshots, snapshotId).map((one) => ({
      ...one,
      lastAt: one.lastAt && move(one.lastAt),
      nextAt: one.nextAt && moveNext(one.nextAt),
    })),
    vms: unique(state.vms, ({ name }) => name),
    news: state.news.map((one) => ({ ...one, at: move(one.at) })),
  };
}

/** One folder can be there for several clients. */
export const exportId = ({ path, client }: OwnState["exports"][number]) =>
  `${path} ${client}`;
export const snapshotId = ({
  dataset,
  schedule,
}: OwnState["snapshots"][number]) => `${dataset} ${schedule}`;

/** The same for the apps. */
export function tidyApps(state: AppsState): AppsState {
  const { move, moveNext } = clockOf(state.now);
  const moveIn = <T extends { at: string }>(one: T): T => ({
    ...one,
    at: move(one.at),
  });
  return {
    ...state,
    checkedAt: state.checkedAt && move(state.checkedAt),
    nextRuns: state.nextRuns.map((one) => ({
      ...one,
      at: moveNext(one.at),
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
