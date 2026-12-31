import type { DriverUpdate } from "../../core/drivers.ts";
import type { MachineLoad, MachineSystem, Pool } from "../../core/types.ts";
import { inLists, minuteMs, type PastHour } from "../../agent/past-usage.ts";
import type { Link } from "./link.ts";
import type {
  AgentMessage,
  AppsState,
  BackupsState,
  OwnState,
  Report,
  UsageReport,
} from "../../agent/protocol.ts";

const earliest = Date.UTC(2000, 0);

/** A date of the past. `byMs` is how far the clock of the machine is behind. */
export const past = (date: string, byMs = 0): string =>
  new Date(
    Math.min(Date.now(), Math.max(earliest, Date.parse(date) + byMs)),
  ).toISOString();

/**
 * Moves all dates from the clock of the machine to that of the den, and leaves out what can't be true.
 * Every date in a report is about the past.
 */
export function tidy(report: Report, clockMs: number): Report {
  const move = (date: string) => past(date, clockMs);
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
      pausedAt: maybe(report.updates.pausedAt),
      runs: report.updates.runs && {
        ...report.updates.runs,
        // This one doesn't come from the clock of the machine.
        builtAt:
          report.updates.runs.builtAt && past(report.updates.runs.builtAt),
      },
      available: report.updates.available && {
        ...report.updates.available,
        since: maybe(report.updates.available.since),
        urgentSince: maybe(report.updates.available.urgentSince),
      },
    },
    changedFiles: report.changedFiles && {
      ...report.changedFiles,
      files: unique(report.changedFiles.files, ({ id }) => id),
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
    move: (date: string) => past(date, byMs),
    moveNext: (date: string) => new Date(Date.parse(date) + byMs).toISOString(),
  };
}

/** The same for what the machine says about itself. */
export function tidyOwn(state: OwnState): OwnState {
  const { look, failed, ups, comeback, trial } = state;
  const { move, moveNext } = clockOf(state.now);
  return {
    ...state,
    look: look && { ...look, at: move(look.at) },
    trial: trial && { ...trial, until: moveNext(trial.until) },
    comeback: comeback && { ...comeback, at: move(comeback.at) },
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
    vms: unique(state.vms, ({ name }) => name).map((vm) => ({
      ...vm,
      states:
        vm.states &&
        unique(vm.states, ({ id }) => id).map((one) => ({
          ...one,
          at: move(one.at),
        })),
    })),
    news: state.news.map((one) => ({ ...one, at: move(one.at) })),
  };
}

/** The same for its backups. */
export function tidyBackups(state: BackupsState): BackupsState {
  const { move, moveNext } = clockOf(state.now);
  const maybe = (date: string | undefined) => date && move(date);
  const next = (date: string | undefined) => date && moveNext(date);
  const busyIn = <T extends { startedAt: string }>(busy: T | undefined) =>
    busy && { ...busy, startedAt: move(busy.startedAt) };
  const targets = unique(state.targets, ({ name }) => name);
  return {
    ...state,
    targets: targets.map((one) => ({
      ...one,
      busy: busyIn(one.busy),
      goodAt: maybe(one.goodAt),
      last: one.last && { ...one.last, endedAt: move(one.last.endedAt) },
      nextAt: next(one.nextAt),
      disk: one.disk && { ...one.disk, seenAt: maybe(one.disk.seenAt) },
      checkedAt: maybe(one.checkedAt),
      test: one.test && { ...one.test, at: move(one.test.at) },
      alerts: unique(one.alerts, ({ kind }) => kind),
    })),
    items: unique(state.items, ({ item }) => itemId(item)).map((one) => ({
      ...one,
      backups: one.backups.map((copy) => ({ ...copy, at: maybe(copy.at) })),
    })),
    vms: unique(state.vms, ({ name }) => name).map((one) => ({
      ...one,
      busy: busyIn(one.busy),
      goodAt: maybe(one.goodAt),
      nextAt: next(one.nextAt),
    })),
  };
}

type Item = BackupsState["items"][number]["item"];
export const itemId = (item: Item): string =>
  item.kind === "app"
    ? `app:${item.app}`
    : item.kind === "folder"
      ? `folder:${item.path}`
      : "machine";
export function readItemId(id: string): Item | undefined {
  const [, kind, name = ""] = /^(app|folder):(.+)$/.exec(id) ?? [];
  if (id === "machine") return { kind: "machine" };
  if (kind === "app") return { kind, app: name };
  return kind === "folder" ? { kind, path: name } : undefined;
}

/** One folder can be there for several clients. */
export const exportId = ({
  path,
  client,
  clients = [client],
}: OwnState["exports"][number]) => [path, ...clients].join(" ");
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
  extra: Pick<MachineSystem, "agentUpdate" | "newerAgent" | "problem">,
): MachineSystem {
  const { bootId, fileSystems, updates, restartNeededSince, previous } = report;
  const { changedFiles, host } = report;
  // The past is in Activity, and every browser gets this each minute.
  const { history: _, ...current } = updates ?? {};
  return {
    name: report.system,
    ...(host && { host }),
    bootId,
    disks: report.disks.map(({ hottestC: _, ...disk }) => disk),
    fileSystems,
    updates: updates && current,
    restartNeededSince,
    previous,
    changedFiles,
    ...extra,
  };
}

export const poolsOf = (
  machineId: string,
  { pools }: Report,
  own?: Pick<OwnState, "vms" | "shares" | "exports">,
): Pool[] =>
  pools.map((pool) => ({
    ...pool,
    id: `${machineId}/${pool.name}`,
    machineId,
    contents: pool.contents.map(({ app, volume, folder, ...entry }) => {
      const vm = volume && own?.vms.find(({ disk }) => disk === volume);
      if (vm)
        return { ...entry, label: vm.name, vmId: `${machineId}/${vm.name}` };
      const path =
        folder &&
        (pool.mountPath && folder.startsWith(`${pool.name}/`)
          ? pool.mountPath.replace(/\/$/, "") + folder.slice(pool.name.length)
          : `/mnt/${folder}`);
      const share = path && own?.shares.find((one) => one.path === path);
      const nfs = path && own?.exports.find((one) => one.path === path);
      return {
        ...entry,
        ...(app && { appId: `${machineId}/${app}` }),
        ...(share && { shareId: `${machineId}/share ${share.name}` }),
        ...(!share &&
          nfs && { shareId: `${machineId}/export ${exportId(nfs)}` }),
      };
    }),
  }));

export function loadOf(
  machineId: string,
  { machine, apps, vms = [] }: UsageReport,
): MachineLoad {
  const idOf = (name: string) => `${machineId}/${name}`;
  return {
    machineId,
    ...(machine && { ...machine, memory: possible(machine.memory) }),
    apps: unique(apps, ({ app }) => app).map(({ app, ...needs }) => ({
      ...{ id: idOf(app), ...needs },
    })),
    vms: unique(vms, ({ vm }) => vm).map(({ vm, cards, ...needs }) => ({
      ...{ id: idOf(vm), ...needs },
      ...(cards && {
        cards: cards.map(({ received, sent, ...card }) => ({
          ...{ ...card, receivedBytes: received, sentBytes: sent },
        })),
      }),
    })),
  };
}

/** Takes the minutes over that a machine knows, on the clock of the den. */
export function hearPast(
  past: PastHour,
  message: Omit<Extract<AgentMessage, { type: "past-usage" }>, "type">,
): void {
  const { now, endedAt, processor, memory, peaks } = message;
  const at = Date.parse(clockOf(now).move(endedAt));
  const oldest = Math.round(at / minuteMs) - processor.length + 1;
  const busyAt = (lists: typeof peaks, i: number) => {
    const [one, other] = [lists.processor[i], lists.memory[i]];
    return one == null || other == null
      ? undefined
      : { processor: one, memory: other };
  };
  for (const i of processor.keys()) {
    const average = busyAt({ processor, memory }, i);
    if (average) past.set(oldest + i, average, busyAt(peaks, i));
  }
}

/** So that its highest moment is known right away, and not only when the minute is over. */
export function noteNow(past: PastHour, { machine }: UsageReport): void {
  if (machine?.cores === undefined) return;
  const memory = possible(machine.memory);
  past.note({
    processor: Math.min(1, machine.cores / machine.threads),
    memory: memory.usedBytes / Math.max(1, memory.totalBytes),
  });
}

/** What each machine is doing now and did in the last hour, as far as it has said. */
export function loadsOf(
  machineId: string,
  link: Pick<Link, "usage" | "past">,
): Pick<DriverUpdate, "loads" | "pastLoads"> {
  const past = link.past.read();
  return {
    ...(link.usage && { loads: [loadOf(machineId, link.usage)] }),
    ...(past && {
      pastLoads: [
        { machineId, ...inLists(past.averages), highest: past.highest },
      ],
    }),
  };
}

/** Where the agent keeps the data of the apps. */
const appsFolder = "/var/lib/snakeden/apps/";

/** Says how much of each file system belongs to apps and VMs. */
export function withParts(
  fileSystems: MachineSystem["fileSystems"],
  apps: AppsState["apps"] | undefined,
  vms: OwnState["vms"] | undefined,
): MachineSystem["fileSystems"] {
  const placeOf = (path: string) =>
    fileSystems
      .filter((one) => path.startsWith(`${one.path.replace(/\/$/, "")}/`))
      .toSorted((a, b) => b.path.length - a.path.length)[0];
  const withApps = placeOf(appsFolder);
  const measured = apps?.flatMap(({ data }) => (data ? [data.bytes] : []));
  const isUncounted = apps?.some(({ deployed, data }) => deployed && !data);
  return fileSystems.map((one) => {
    const { usedBytes } = one.usage;
    // It's measured once a day, and copies can share their space, so it can be more than there is.
    const fitting = (sizes: number[]) =>
      Math.min(
        usedBytes,
        sizes.reduce((sum, bytes) => sum + bytes, 0),
      );
    const files = vms?.flatMap(({ disk, fileBytes }) =>
      disk && fileBytes && placeOf(disk) === one ? [fileBytes] : [],
    );
    const appBytes =
      one === withApps && measured?.length ? fitting(measured) : undefined;
    const vmBytes = files?.length
      ? Math.min(fitting(files), usedBytes - (appBytes ?? 0))
      : undefined;
    return {
      ...one,
      ...(appBytes !== undefined && { appBytes }),
      ...(vmBytes !== undefined && { vmBytes }),
      ...(one === withApps && isUncounted && { isUncounted: true as const }),
    };
  });
}
