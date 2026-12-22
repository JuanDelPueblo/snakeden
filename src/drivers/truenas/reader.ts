import type { Database } from "bun:sqlite";
import type { DriverUpdate } from "../../core/drivers.ts";
import { logError } from "../../core/log.ts";
import type { Machine, Pool } from "../../core/types.ts";
import {
  type Dataset,
  datasetProperties,
  poolContents,
  poolUsage,
} from "../../zfs/contents.ts";
import {
  type DiskReply,
  type PoolAdvice,
  type PoolReply,
  type Temperatures,
  translatePool,
} from "../../zfs/pools.ts";
import {
  type AlertCategories,
  type AlertReply,
  failedAgain,
  joinAlerts,
} from "./alerts.ts";
import { createMemory } from "./memory.ts";
import {
  type Call,
  ConnectionLost,
  type DateReply,
  LoginRefused,
  RpcError,
  sessionEnded,
} from "./rpc.ts";
import {
  createTaskWatch,
  type Replication,
  readTasks,
  type TaskAlert,
} from "./tasks.ts";
import { readVms, translateVm } from "./vms.ts";
import { cleanReason } from "./words.ts";

/** The live statistics. TrueNAS sends them every ten seconds (plugins/reporting/events.py). */
export const statistics = 'reporting.realtime:{"interval": 10}';

type Statistics = {
  cpu?: { cpu?: { usage?: number } };
  memory?: {
    arc_size: number;
    physical_memory_total: number;
    physical_memory_available: number;
  };
};

const parts = {
  facts: "the start time",
  tasks: "backup tasks",
  storage: "storage",
  vms: "VMs",
  alerts: "alerts",
};
type Part = keyof typeof parts;

export const poolAdvice: PoolAdvice = {
  look: "Look at it in TrueNAS.",
  damagedFiles: "Find them in TrueNAS and restore them from a backup.",
  turnedOff: "Turn it on again in TrueNAS, or replace it.",
};

/**
 * Reads TrueNAS and reports what it understood. It only calls methods that read. One part that fails
 * leaves the others alone and becomes an alert, so that nothing goes missing silently.
 */
export function createReader(
  source: string,
  machine: { id: string; name: string },
  username: string,
  database: Database,
  report: (update: DriverUpdate) => void,
) {
  const facts: Pick<Machine, "id"> & Partial<Machine> = {
    id: machine.id,
    capabilities: ["storage", "vms"],
  };
  // Even before the first answer, so that the pages exist and can say why there isn't one.
  report({ machines: [{ ...facts }] });
  let timeZone = "UTC";
  let titles: Map<string, string> | null = null;
  let copies = new Map<string, "local" | "remote">();
  let pools: Pool[] = [];
  let disks = new Map<string, DiskReply>();
  let temperatures: Temperatures = {};
  let vmDisks = new Map<string, string>();
  let reported: AlertReply[] = [];
  // TrueNAS doesn't tell when an alert was dismissed.
  const memory = createMemory<number>(
    database,
    `dismissals ${source}`,
    "when alerts were dismissed",
  );
  let dismissals = new Map(memory.entries);
  /** Dismissed alerts that count again, also while their task runs once more, by uuid. */
  const reopened = new Set<string>();
  let taskAlerts: TaskAlert[] = [];
  const checkTasks = createTaskWatch(database, source);
  const failed = new Map<Part, { reason: string; since: string }>();
  /** The parts whose alerts nobody knows, because they were never read. */
  const unknown = new Set<Part>(["tasks", "alerts"]);

  const read: Record<Part, (call: Call) => Promise<void>> = {
    async facts(call) {
      const info = await call<{ boottime: DateReply; timezone: string }>(
        "system.info",
      );
      timeZone = info.timezone;
      // TrueNAS calculates this from the uptime each time, so it moves by some milliseconds.
      const started = Math.round(info.boottime.$date / 10_000) * 10_000;
      facts.startedAt = new Date(started).toISOString();
      report({ machines: [{ ...facts }] });
    },

    async tasks(call) {
      const tasks = await readTasks(call);
      copies = copyTargets(tasks.replications);
      taskAlerts = checkTasks(tasks, timeZone, Date.now());
    },

    async storage(call) {
      // One of these can take a minute on a busy machine, or when a disk is dying. That must not hide
      // what `pool.query` says about the pool.
      const details = Promise.allSettled([
        call<Dataset[]>("pool.dataset.query", [
          [],
          {
            extra: {
              flat: false,
              properties: datasetProperties,
              retrieve_user_props: false,
            },
          },
        ]),
        call<DiskReply[]>("disk.query", [
          [],
          { select: ["name", "model", "size", "type"] },
        ]).then((all) => {
          disks = new Map(all.map((disk) => [disk.name, disk]));
        }),
        // TrueNAS keeps these for five minutes, so asking doesn't wake sleeping disks more often.
        call<Temperatures>("disk.temperatures")
          .catch((error: unknown) => {
            if (error instanceof RpcError) return {};
            throw error;
          })
          .then((all) => {
            temperatures = all;
          }),
        readVmDisks(call).then((all) => {
          vmDisks = all;
        }),
      ]);
      const replies = await call<PoolReply[]>("pool.query", [
        [],
        {
          select: [
            "name",
            "status",
            "healthy",
            "status_code",
            "scan",
            "topology",
          ],
        },
      ]);

      const show = (datasets: Dataset[]) => {
        const roots = new Map(datasets.map((dataset) => [dataset.id, dataset]));
        pools = replies.map((reply) => {
          const id = `${machine.id}/${reply.name}`;
          const root = roots.get(reply.name);
          const translated = translatePool(
            reply,
            disks,
            temperatures,
            poolAdvice,
          );
          // What TrueNAS doesn't say now stays as it was, such as the size of a pool that can't be opened.
          const before = pools.find((pool) => pool.id === id);
          return {
            id,
            machineId: machine.id,
            ...translated,
            checkedAt:
              translated.checkedAt === undefined
                ? before?.checkedAt
                : translated.checkedAt,
            usage: root
              ? poolUsage(root)
              : (before?.usage ?? { usedBytes: 0, totalBytes: 0 }),
            contents: root
              ? poolContents(root, machine.id, { vmDisks, copies })
              : (before?.contents ?? []),
          };
        });
        report({ pools });
      };
      // The first time, the sizes are worth waiting for.
      if (pools.length > 0) {
        show([]);
        reportAlerts();
      }
      const [datasets, ...others] = await details;
      show(datasets.status === "fulfilled" ? datasets.value : []);
      for (const detail of [datasets, ...others]) {
        if (detail.status === "rejected") throw detail.reason;
      }
    },

    async vms(call) {
      const vms = await readVms(call);
      report({ vms: vms.map((vm) => translateVm(vm, machine.id)) });
    },

    async alerts(call) {
      if (!titles) {
        const categories = await call<AlertCategories>("alert.list_categories");
        titles = new Map(
          categories.flatMap(({ classes }) =>
            classes.map(({ id, title }) => [id, title] as const),
          ),
        );
      }
      const before = new Map(reported.map((alert) => [alert.uuid, alert]));
      reported = await call<AlertReply[]>("alert.list");
      dismissals = new Map(
        reported.flatMap(({ uuid, dismissed }) => {
          if (!dismissed) return [];
          const at =
            before.get(uuid)?.dismissed === false
              ? Date.now()
              : dismissals.get(uuid);
          return at === undefined ? [] : [[uuid, at] as const];
        }),
      );
      memory.save(dismissals);
      for (const uuid of reopened) {
        const was = before.get(uuid);
        const alert = reported.find((one) => one.uuid === uuid);
        // Its task has worked, or someone has dismissed it once more.
        if (!alert || (alert.dismissed && !was?.dismissed)) {
          reopened.delete(uuid);
        }
      }
    },
  };

  const running = new Map<Part, Promise<void>>();
  const waiting = new Map<Part, Promise<void>>();

  /**
   * Reads a part when the last read of it is over. Two at once could finish in the wrong order and
   * bring an old state back, and a slow TrueNAS would get more of them with every event.
   */
  function readInTurn(part: Part, call: Call): Promise<void> {
    // One that hasn't started yet will see the newest state too.
    const next = waiting.get(part);
    if (next) return next;
    const last = running.get(part) ?? Promise.resolve();
    const turn = last
      .catch(() => {})
      .then(() => {
        waiting.delete(part);
        running.set(part, turn);
        return read[part](call);
      });
    waiting.set(part, turn);
    return turn;
  }

  /** Reads some parts and reports the alerts, which depend on all of them. */
  async function refresh(call: Call, names: Part[]) {
    await Promise.all(
      names.map(async (name) => {
        try {
          await readInTurn(name, call);
          failed.delete(name);
          unknown.delete(name);
        } catch (error) {
          if (error instanceof ConnectionLost) throw error;
          if (sessionEnded(error)) throw new ConnectionLost();
          if (error instanceof RpcError && error.errname === "EACCES") {
            throw new LoginRefused(
              `The user "${username}" isn't allowed to read everything on ${machine.name}. Give it the roles Readonly Admin and VM Write in TrueNAS.`,
            );
          }
          const since = failed.get(name)?.since ?? new Date().toISOString();
          failed.set(name, { reason: reasonOf(error), since });
        }
      }),
    );
    reportAlerts();
  }

  function reportAlerts() {
    for (const uuid of failedAgain(reported, taskAlerts, dismissals)) {
      reopened.add(uuid);
    }
    report({
      alerts: [
        ...joinAlerts(
          source,
          machine.id,
          reported.map((alert) =>
            reopened.has(alert.uuid) ? { ...alert, dismissed: false } : alert,
          ),
          taskAlerts,
          titles ?? new Map(),
          pools,
        ),
        ...[...failed].map(([name, { reason, since }]) => ({
          id: `${source}/unread/${name}`,
          machineId: machine.id,
          source,
          level: "warning" as const,
          title: `Couldn't load ${parts[name]} on ${machine.name}`,
          text: `What is shown may be old. ${reason}`,
          ...(unknown.has(name) && { hidesOthers: true as const }),
          since,
        })),
      ],
    });
  }

  return {
    async readAll(call: Call) {
      // Storage needs the replication targets, and tasks need the time zone.
      await refresh(call, ["facts"]);
      await refresh(call, ["tasks"]);
      await refresh(call, ["storage", "vms", "alerts"]);
    },
    refresh,

    readStatistics(fields: unknown) {
      const { cpu, memory } = (fields ?? {}) as Statistics;
      facts.online = true;
      if (cpu?.cpu?.usage !== undefined) {
        facts.cpuUse = Math.min(1, Math.max(0, cpu.cpu.usage / 100));
      }
      if (memory?.physical_memory_total) {
        const total = memory.physical_memory_total;
        // The file cache (ARC) gives its memory back on demand, so the TrueNAS dashboard shows it
        // apart from what is in use.
        const used =
          total - memory.physical_memory_available - (memory.arc_size ?? 0);
        facts.memory = { usedBytes: Math.max(0, used), totalBytes: total };
      }
      report({ machines: [{ ...facts }] });
    },

    setOnline() {
      facts.online = true;
      report({ machines: [{ ...facts }] });
    },
  };
}

function reasonOf(error: unknown): string {
  if (error instanceof RpcError) return cleanReason(error.message);
  logError("A reply from TrueNAS couldn't be understood", error);
  return "TrueNAS answered in an unexpected way.";
}

/** Which volume belongs to which virtual machine. */
async function readVmDisks(call: Call): Promise<Map<string, string>> {
  const [vms, devices] = await Promise.all([
    readVms(call),
    call<{ vm: number; attributes: { path: string | null } }[]>(
      "vm.device.query",
      [[["attributes.dtype", "=", "DISK"]], { select: ["vm", "attributes"] }],
    ),
  ]);
  const names = new Map(vms.map((vm) => [vm.id, vm.name]));
  const prefix = "/dev/zvol/";
  return new Map(
    devices.flatMap(({ vm, attributes: { path } }) => {
      const name = names.get(vm);
      if (!name || !path?.startsWith(prefix)) return [];
      // Paths of volumes write a space as "+" (`zvol_path_to_name` in plugins/zfs_/utils.py).
      const volume = path.slice(prefix.length).replaceAll("+", " ");
      return [[volume, name] as const];
    }),
  );
}

export function copyTargets(
  replications: Pick<
    Replication,
    "transport" | "direction" | "target_dataset"
  >[],
): Map<string, "local" | "remote"> {
  return new Map(
    replications
      .filter((task) => task.transport === "LOCAL" || task.direction === "PULL")
      .map((task) => [
        task.target_dataset,
        task.transport === "LOCAL" ? "local" : "remote",
      ]),
  );
}
