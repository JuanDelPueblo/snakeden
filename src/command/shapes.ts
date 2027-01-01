import type {
  App,
  Automation,
  Backup,
  ConfigSource,
  DenState,
  Machine,
  MachineBackups,
  Operation,
  Vm,
} from "../core/types.ts";
import type { FoundProblem } from "../web/find-problems.ts";

/**
 * What `--json` answers. docs/command-line.md promises these shapes: a field can be added, but none may
 * change or go away. So they don't follow the types of the den by themselves.
 */

/** Without the fields that nobody knows. */
const known = <T extends object>(value: T): T =>
  Object.fromEntries(
    Object.entries(value).filter(([, one]) => one !== undefined),
  ) as T;

export const machineShape = (
  machine: Machine,
  { apps, loads }: Pick<DenState, "apps" | "loads">,
) => {
  const load = loadOf(loads, machine.id);
  return known({
    id: machine.id,
    name: machine.name,
    state:
      machine.online === null
        ? "unknown"
        : machine.online
          ? "online"
          : "offline",
    offlineSince: machine.offlineSince,
    startedAt: machine.startedAt,
    system: machine.system?.name,
    apps: apps.filter(({ machineId }) => machineId === machine.id).length,
    // Programs that read this expect it, but no system of a machine comes as one update.
    updateAvailable: false,
    restartNeeded: machine.system?.restartNeededSince !== undefined,
    cpuUse:
      load?.cores !== undefined && load.threads
        ? Math.round((load.cores / load.threads) * 1000) / 1000
        : undefined,
    memory: load?.memory,
  });
};

/** An older den says nothing about this. */
const loadOf = (loads: DenState["loads"] | undefined, machineId: string) =>
  loads?.find((one) => one.machineId === machineId);
const needsOf = ({ loads }: Pick<DenState, "loads">, { id, machineId }: App) =>
  loadOf(loads, machineId)?.apps.find((one) => one.id === id);

export const appShape = (app: App, state: Pick<DenState, "loads">) =>
  known({
    id: app.id,
    name: app.name,
    machine: app.machineId,
    state: app.state,
    busy: app.isBusy === true,
    services: app.services.map(({ name, image, state }) => ({
      ...{ name, image, state },
    })),
    updateAvailable: app.updateAvailable,
    updates: (app.updates ?? []).map(
      ({ changes, major, unsure, why, highest, problem }) =>
        known({ changes, major, unsure, why, highest, problem }),
    ),
    updatesItself: app.updatesItself === true,
    memoryBytes: needsOf(state, app)?.memoryBytes,
    dataBytes: app.dataBytes,
    problem: app.installProblem,
  });

export const vmShape = (vm: Vm) =>
  known({
    id: vm.id,
    name: vm.name,
    machine: vm.machineId,
    state: vm.state,
    cpus: vm.cpus,
    memoryBytes: vm.memoryBytes,
    startsWithMachine: vm.startsWithMachine,
    problem: vm.problem,
  });

export const jobShape = (job: Automation) =>
  known({
    id: job.id,
    name: job.name,
    app: job.appId,
    running: job.running,
    schedule: job.schedule,
    waitsFor: job.waitsFor,
    built: job.builds?.newest,
    off: job.isOff,
    nextRunAt: job.nextRunAt,
    lastRun: job.lastRun,
  });

export const backupsShape = ({
  machineId,
  targets,
  items,
}: MachineBackups) => ({
  machine: machineId,
  targets: targets.map((target) =>
    known({
      id: target.id,
      name: target.name,
      kind: target.kind,
      busy: target.busy !== undefined,
      goodAt: target.goodAt,
      nextAt: target.nextAt,
      bytes: target.bytes,
      problems: target.problems.map(({ text }) => text),
    }),
  ),
  without: withoutBackup(items).map(({ name }) => name),
});

export const withoutBackup = (items: MachineBackups["items"]) =>
  items.filter(({ isLeftOut, copies }) => {
    return !isLeftOut && !copies.some(({ at }) => at);
  });

export const backupShape = (backup: Backup) =>
  known({
    id: backup.id,
    target: backup.target,
    at: backup.at,
    bytes: backup.bytes,
    incomplete: backup.isIncomplete === true,
  });

export const configShape = (source: ConfigSource) =>
  known({
    id: source.id,
    name: source.name,
    commit: source.commit,
    checkedAt: source.checkedAt,
    changes: source.changes.map(
      ({ id, kind, title, details, warning, diff, problem }) =>
        known({ id, kind, title, details, warning, diff, problem }),
    ),
    problem: source.problem,
    open: source.open,
  });

export const changeShape = (operation: Operation) =>
  known({
    id: operation.id,
    title: operation.title,
    action: operation.action,
    target: operation.target,
    status: operation.status,
    steps: operation.steps.map(({ title, status }) => ({ title, status })),
    startedAt: operation.startedAt,
    finishedAt: operation.finishedAt,
    problem: operation.problem ?? operation.asks,
    from: operation.from,
    automatic: operation.automatic === true,
  });

export const statusShape = (
  den: { address: string; rights: string; name: string },
  { machines, apps }: DenState,
  problems: FoundProblem[],
) => ({
  den: den.address,
  name: den.name,
  rights: den.rights,
  machines: machines.length,
  machinesOffline: machines.filter(({ online }) => online === false).length,
  apps: apps.length,
  problems: problems.map(({ level, title, text, since, machineId }) =>
    known({ level, title, text, since, machine: machineId }),
  ),
});
