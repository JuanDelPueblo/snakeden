import type { MachineSystem, Pool } from "../../core/types.ts";
import type { Report } from "../../helper/protocol.ts";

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

const possible = ({ usedBytes, totalBytes }: Pool["usage"]) => ({
  usedBytes: Math.min(usedBytes, totalBytes),
  totalBytes,
});

export function systemOf(
  report: Report,
  extra: Pick<MachineSystem, "helperUpdate" | "problem">,
): MachineSystem {
  const { bootId, fileSystems, updates, restartNeededSince, previous } = report;
  return {
    name: report.system,
    bootId,
    disks: report.disks.map(({ hottestC: _, ...disk }) => disk),
    fileSystems,
    updates,
    restartNeededSince,
    ...(report.systemKind === "image" && { isImage: true }),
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
