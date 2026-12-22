import type { Database } from "bun:sqlite";
import { logError } from "../../core/log.ts";
import type { Alert, Level } from "../../core/types.ts";
import type { DateReply } from "./pools.ts";
import type { Call } from "./rpc.ts";
import { cleanReason, duration } from "./words.ts";

/** A cron schedule in the time zone of the machine. Snapshots add a time window. */
type Schedule = {
  minute: string;
  hour: string;
  dom: string;
  month: string;
  dow: string;
  begin?: string;
  end?: string;
};

/** Set by middlewared/plugins/zettarepl.py for snapshots and replications. */
type TaskState = {
  state: string;
  datetime?: DateReply;
  error?: string;
  reason?: string | null;
  progress?: unknown;
};

/** `pool.snapshottask.query` (plugins/snapshot.py) */
type SnapshotTask = {
  id: number;
  dataset: string;
  enabled: boolean;
  allow_empty: boolean;
  schedule: Schedule;
  state: TaskState;
};

/** `replication.query` (plugins/replication.py) */
export type Replication = {
  id: number;
  name: string;
  enabled: boolean;
  auto: boolean;
  direction: "PUSH" | "PULL";
  transport: string;
  target_dataset: string;
  schedule: Schedule | null;
  restrict_schedule: Schedule | null;
  periodic_snapshot_tasks: { schedule?: Schedule }[];
  state: TaskState;
};

/** `cloud_backup.query` and `cloudsync.query` (plugins/cloud_backup/crud.py, plugins/cloud_sync.py) */
type CloudTask = {
  id: number;
  description: string;
  enabled: boolean;
  /** Its folder is encrypted and not unlocked, so TrueNAS cannot run it. */
  locked: boolean | null;
  schedule: Schedule;
  /** The running job, else the newest one. After a restart, the last finished one. */
  job?: {
    state: string;
    time_started?: DateReply | null;
    time_finished?: DateReply | null;
    error?: string | null;
    progress?: unknown;
  } | null;
};

export type TaskReplies = {
  snapshots: SnapshotTask[];
  replications: Replication[];
  cloudBackups: CloudTask[];
  cloudSyncs: CloudTask[];
};

/** Without `select`, these replies contain cloud passwords and private SSH keys. */
const cloudFields = [
  "id",
  "description",
  "enabled",
  "locked",
  "schedule",
  "job.state",
  "job.time_started",
  "job.time_finished",
  "job.error",
  "job.progress",
];
const replicationFields = [
  "id",
  "name",
  "enabled",
  "auto",
  "direction",
  "transport",
  "target_dataset",
  "schedule",
  "restrict_schedule",
  "periodic_snapshot_tasks",
  "state.state",
  "state.datetime",
  "state.error",
  "state.reason",
  "state.progress",
];
const snapshotFields = [
  "id",
  "dataset",
  "enabled",
  "allow_empty",
  "schedule",
  "state",
];

export async function readTasks(call: Call): Promise<TaskReplies> {
  const [snapshots, replications, cloudBackups, cloudSyncs] = await Promise.all(
    [
      call<SnapshotTask[]>("pool.snapshottask.query", [
        [],
        { select: snapshotFields },
      ]),
      call<Replication[]>("replication.query", [
        [],
        { select: replicationFields },
      ]),
      call<CloudTask[]>("cloud_backup.query", [[], { select: cloudFields }]),
      call<CloudTask[]>("cloudsync.query", [[], { select: cloudFields }]),
    ],
  );
  return { snapshots, replications, cloudBackups, cloudSyncs };
}

/** An alert that TrueNAS itself reports too. `alerts.ts` shows only one of the two. */
export type TaskAlert = Omit<Alert, "machineId" | "source"> & {
  /** Matches `truenasKey` in alerts.ts. */
  sameAs?: string;
  /** When the run ended that failed, in milliseconds. */
  failedAt?: number;
};

type Condition = {
  /** Unique among all tasks, for example "cloud_backup/3". */
  key: string;
  /** In words, for example 'Cloud backup "Photos"'. */
  name: string;
  state: "waiting" | "running" | "failed" | "held" | "locked" | "idle";
  /** When the state began, in milliseconds. */
  since?: number;
  reason?: string | null;
  /** Changes when a running task gets further. */
  progress?: unknown;
  /** Null when the task runs only by hand, or its last run says nothing about its schedule. */
  schedule: Schedule | null;
  lastRun?: number;
  /** The key of the alert that TrueNAS has for each of these. */
  failureKey: string;
  lockedKey?: string;
};

const hour = 3_600_000;
const day = 24 * hour;
/** One long backup may hold up the next for a while. Half a night is too long. */
const patience = 6 * hour;
const longestRun = 7 * day;
const criticalAfter = 3 * day;

/** What a task looked like, and since when. */
type Seen = { looks: string; since: number };

/**
 * Finds tasks that fail, wait, hang or stopped running. TrueNAS reports only failures: a task that
 * waits behind another one, or never starts, stays silent there for as long as it lasts.
 */
export function createTaskWatch(database: Database, source: string) {
  const row = `tasks ${source}`;
  const saved = database
    .query<{ value: string }, [string]>(
      "SELECT value FROM preferences WHERE key = ?",
    )
    .get(row)?.value;
  /**
   * TrueNAS doesn't keep when the progress of a task last moved. The database does, or every restart
   * of the den would make a stuck task look like one that has just started.
   */
  const seen = new Map<string, Seen>(saved ? JSON.parse(saved) : []);
  let before = saved;
  /** The schedule of each task, and since when it applies if the den saw it begin. */
  const plans = new Map<string, { schedule: string; since?: number }>();
  let isFirst = true;

  function save() {
    const value = JSON.stringify([...seen]);
    if (value === before) return;
    try {
      database
        .query(
          "INSERT INTO preferences VALUES (?, ?) ON CONFLICT DO UPDATE SET value = excluded.value",
        )
        .run(row, value);
      before = value;
    } catch (error) {
      logError("Couldn't save since when backups are stuck", error);
    }
  }

  return function check(
    replies: TaskReplies,
    timeZone: string,
    now: number,
  ): TaskAlert[] {
    const tasks = conditions(replies);
    const keys = new Set(tasks.map((task) => task.key));
    for (const known of [seen, plans]) {
      for (const key of known.keys()) if (!keys.has(key)) known.delete(key);
    }

    const alerts = tasks.flatMap((task) => {
      const looks = JSON.stringify([task.state, task.progress, task.lastRun]);
      let unchanged = seen.get(task.key);
      if (unchanged?.looks !== looks) {
        unchanged = { looks, since: now };
        seen.set(task.key, unchanged);
      }
      const schedule = JSON.stringify(task.schedule);
      let plan = plans.get(task.key);
      if (plan?.schedule !== schedule) {
        plan = { schedule, since: isFirst ? undefined : now };
        plans.set(task.key, plan);
      }
      return judge(task, unchanged.since, plan.since, timeZone, now) ?? [];
    });
    isFirst = false;
    save();
    return alerts;
  };
}

function judge(
  task: Condition,
  unchangedSince: number,
  plannedSince: number | undefined,
  timeZone: string,
  now: number,
): TaskAlert | null {
  const since = task.since ?? unchangedSince;
  const alert = (
    kind: string,
    title: string,
    text: string,
    level: Level,
    from = since,
  ): TaskAlert => ({
    id: `${task.key}/${kind}`,
    title: `${task.name} ${title}`,
    text,
    level,
    since: new Date(from).toISOString(),
  });
  const age = now - since;
  const howBad = (ms: number): Level =>
    ms >= criticalAfter ? "critical" : "warning";

  switch (task.state) {
    case "failed":
      return {
        ...alert(
          "failed",
          "failed",
          cleanReason(task.reason ?? ""),
          "critical",
        ),
        sameAs: task.failureKey,
        failedAt: since,
      };
    case "locked":
      return {
        ...alert(
          "locked",
          "can't run because its folder is locked",
          "Unlock the folder in TrueNAS.",
          "critical",
        ),
        sameAs: task.lockedKey,
      };
    case "held":
      return alert(
        "held",
        "is on hold",
        cleanReason(task.reason ?? ""),
        "warning",
      );
    case "waiting": {
      // TrueNAS sets a new date each time the schedule comes around, so the older one counts.
      const waiting = now - Math.min(since, unchangedSince);
      if (waiting < patience) return null;
      return alert(
        "waiting",
        `has been waiting to start for ${duration(waiting)}`,
        "Stop the task that blocks it in TrueNAS, then run it again.",
        howBad(waiting),
        now - waiting,
      );
    }
    case "running": {
      const still = now - unchangedSince;
      if (still < patience && age < longestRun) return null;
      return alert(
        "running",
        still >= patience
          ? `has made no progress for ${duration(still)}`
          : `has been running for ${duration(age)}`,
        still >= patience
          ? "Stop it in TrueNAS, then run it again."
          : "Look at it in TrueNAS.",
        howBad(Math.max(still, age)),
      );
    }
    case "idle": {
      // For a task that never ran, count from when it was first seen.
      const last = task.lastRun ?? unchangedSince;
      // A task that was off, or had another schedule, missed nothing during that time.
      const from = Math.max(last, plannedSince ?? 0);
      if (!task.schedule || !missedTwice(task.schedule, from, timeZone, now)) {
        return null;
      }
      const text = "Check its schedule in TrueNAS.";
      return task.lastRun === undefined
        ? alert("overdue", "never ran", text, "warning", last)
        : alert(
            "overdue",
            `hasn't run for ${duration(now - last)}`,
            text,
            howBad(now - last),
            last,
          );
    }
  }
}

/** Whether two scheduled times passed since then. One alone may just be about to start. */
function missedTwice(
  schedule: Schedule,
  from: number,
  timeZone: string,
  now: number,
): boolean {
  const { minute, hour: hours, dom, month, dow, begin, end } = schedule;
  const window = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
  });
  let time = new Date(from);
  let missed = 0;
  // The limit ends the search for a window that no scheduled time falls into.
  for (let i = 0; i < 3000 && missed < 2; i++) {
    const next = nextTime(
      `${minute} ${hours} ${dom} ${month} ${dow}`,
      time,
      timeZone,
    );
    if (!next || next.getTime() > now) return false;
    time = next;
    const clock = window.format(next);
    if (clock >= (begin ?? "00:00") && clock <= (end ?? "23:59")) missed++;
  }
  return missed === 2 && now - time.getTime() > hour;
}

/**
 * TrueNAS accepts more than Bun does, such as "L" for the last day of the month. Such a task counts as
 * never due, because an error here would end the watch on every other task.
 */
function nextTime(cron: string, after: Date, timeZone: string): Date | null {
  try {
    return Bun.cron.parse(cron, after, { tz: timeZone }) ?? null;
  } catch {
    return null;
  }
}

function conditions(replies: TaskReplies): Condition[] {
  return [
    ...replies.snapshots
      .filter((task) => task.enabled)
      .map((task) => ({
        ...fromTaskState(task.state),
        key: `snapshot/${task.id}`,
        name: `Snapshot task "${task.dataset}"`,
        // With this off, an unchanged folder gets no snapshot and the date stays old.
        schedule: task.allow_empty ? task.schedule : null,
        failureKey: `SnapshotFailed/${task.dataset}`,
      })),
    ...replies.replications
      .filter((task) => task.enabled)
      .map((task) => ({
        ...fromTaskState(task.state),
        key: `replication/${task.id}`,
        name: `Backup copy "${task.name}"`,
        schedule: task.auto
          ? (task.schedule ??
            task.restrict_schedule ??
            task.periodic_snapshot_tasks[0]?.schedule ??
            null)
          : null,
        failureKey: `ReplicationFailed/${task.name}`,
      })),
    ...replies.cloudBackups
      .filter((task) => task.enabled)
      .map((task) => fromCloudTask(task, "cloud_backup", "CloudBackup")),
    ...replies.cloudSyncs
      .filter((task) => task.enabled)
      .map((task) => fromCloudTask(task, "cloudsync", "CloudSync")),
  ];
}

const states: Record<string, Condition["state"]> = {
  WAITING: "waiting",
  RUNNING: "running",
  ERROR: "failed",
  FAILED: "failed",
  HOLD: "held",
};

function fromTaskState(
  state: TaskState,
): Pick<Condition, "state" | "since" | "reason" | "progress" | "lastRun"> {
  const at = state.datetime?.$date;
  return {
    state: states[state.state] ?? "idle",
    since: at,
    reason: state.error ?? state.reason,
    progress: state.progress,
    lastRun: state.state === "FINISHED" ? at : undefined,
  };
}

function fromCloudTask(
  task: CloudTask,
  service: string,
  kind: string,
): Condition {
  const { job } = task;
  const state = task.locked ? "locked" : (states[job?.state ?? ""] ?? "idle");
  const started = job?.time_started?.$date;
  return {
    key: `${service}/${task.id}`,
    name: `Cloud backup "${task.description || task.id}"`,
    state,
    // `time_started` is when the job was created, so it also tells since when it waits.
    since:
      state === "failed"
        ? (job?.time_finished?.$date ?? started)
        : state === "locked"
          ? undefined
          : started,
    reason: job?.error,
    progress: job?.progress,
    schedule: task.schedule,
    lastRun: started,
    failureKey: `${kind}TaskFailed/${task.id}`,
    lockedKey: `TaskLocked/${kind}/${task.id}`,
  };
}
