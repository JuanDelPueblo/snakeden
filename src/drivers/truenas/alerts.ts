import type { Alert, Level, Pool } from "../../core/types.ts";
import type { DateReply } from "./pools.ts";
import type { TaskAlert } from "./tasks.ts";
import { plainText, sentenceCase, withoutJargon } from "./words.ts";

/** An entry of `alert.list` (AlertSerializer in middlewared/plugins/alert.py). */
export type AlertReply = {
  uuid: string;
  klass: string;
  args: unknown;
  datetime: DateReply;
  dismissed: boolean;
  /** The text with the values filled in. May contain HTML. */
  formatted: string | null;
  text: string;
  level: string;
};

/** `alert.list_categories`. The only place where TrueNAS gives alerts a title. */
export type AlertCategories = { classes: { id: string; title: string }[] }[];

const levels: Record<string, Level> = {
  INFO: "info",
  NOTICE: "info",
  WARNING: "warning",
  ERROR: "critical",
  CRITICAL: "critical",
  ALERT: "critical",
  EMERGENCY: "critical",
};

/** TrueNAS also uses alerts to say that something went well. */
const goodNews = new Set([
  "ReplicationSuccess",
  "RsyncSuccess",
  "ScrubStarted",
  "UPSOnline",
  "UPSCommok",
  "EnclosureHealthy",
]);

/** The end of a task and the alert about it are not noted at the same moment. */
const sameMoment = 60_000;

/**
 * Joins what TrueNAS reports with what `tasks.ts` found, so that no failure shows up twice. Both have the
 * same id for a failure, because TrueNAS's own alert comes first and stays while the task runs again.
 */
export function joinAlerts(
  source: string,
  machineId: string,
  reported: AlertReply[],
  tasks: TaskAlert[],
  titles: Map<string, string>,
  pools: Pool[],
): Alert[] {
  const about = new Map(reported.map((alert) => [truenasKey(alert), alert]));
  // A failure that someone dismissed in TrueNAS stays dismissed here.
  const shownTasks = tasks.filter(
    (task) => !(task.sameAs && about.get(task.sameAs)?.dismissed),
  );
  const covered = new Set(shownTasks.map((task) => task.sameAs));

  const alerts = [
    ...shownTasks.map(({ sameAs, failedAt: _, ...task }) => ({
      ...task,
      id: `${source}/${sameAs ?? task.id}`,
      isAboutStorage: true,
    })),
    ...reported
      .filter(
        (alert) =>
          !alert.dismissed &&
          !goodNews.has(alert.klass) &&
          !covered.has(truenasKey(alert)),
      )
      .map((alert) => ({
        id: `${source}/${truenasKey(alert)}`,
        level: levels[alert.level] ?? "warning",
        ...describe(alert, titles, pools),
        isAboutStorage:
          /volume|pool|disk|smart|scrub|quota/i.test(alert.klass) || undefined,
        since: new Date(alert.datetime.$date).toISOString(),
      })),
  ].map((alert) => ({ ...alert, machineId, source }));
  // Several snapshot tasks of one folder fail under the same name.
  return [...new Map(alerts.map((alert) => [alert.id, alert])).values()];
}

/**
 * The dismissed alerts whose task has failed once more since then, by their uuid. TrueNAS has one alert
 * for all failures of a cloud backup, with the date of the first, and it stays dismissed until a run
 * succeeds (`__handle_alert` in plugins/alert.py).
 */
export function failedAgain(
  reported: AlertReply[],
  tasks: TaskAlert[],
  /** When each alert was dismissed, by its uuid, as far as the den saw it happen. */
  dismissals: Map<string, number>,
): string[] {
  return reported
    .filter((alert) => {
      if (!alert.dismissed) return false;
      const key = truenasKey(alert);
      const dismissedAt = dismissals.get(alert.uuid) ?? alert.datetime.$date;
      return tasks.some(
        ({ sameAs, failedAt = 0 }) =>
          sameAs === key && failedAt > dismissedAt + sameMoment,
      );
    })
    .map(({ uuid }) => uuid);
}

/** Names what an alert is about: the failed task by its id or name, otherwise the alert itself. */
function truenasKey(alert: AlertReply): string {
  const args = (alert.args ?? {}) as {
    id?: number;
    name?: string;
    type?: string;
  };
  switch (alert.klass) {
    case "SnapshotFailed":
    case "ReplicationFailed":
      return `${alert.klass}/${args.name}`;
    case "CloudBackupTaskFailed":
    case "CloudSyncTaskFailed":
      return `${alert.klass}/${args.id}`;
    // `generate_locked_alert` in service/sharing_service.py. The type is "CloudBackup", for example.
    case "TaskLocked":
      return `${alert.klass}/${args.type}/${args.id}`;
    default:
      return alert.uuid;
  }
}

function describe(
  alert: AlertReply,
  titles: Map<string, string>,
  pools: Pool[],
): Pick<Alert, "title" | "text" | "poolId"> {
  const text = withoutJargon(plainText(alert.formatted ?? alert.text));
  if (alert.klass === "VolumeStatus") {
    const { volume } = alert.args as { volume: string };
    const pool = pools.find(({ name }) => name === volume);
    return {
      title: pool?.problem ?? `Pool ${volume} has a problem`,
      text: pool?.problem ? pool.advice : text,
      poolId: pool?.id,
    };
  }
  // The first sentence says which disk or folder it is about. The title that TrueNAS has for this kind of
  // alert doesn't, so it only stands in for a sentence that is too long or that starts a list.
  const [, first = "", rest = ""] =
    /^(.+?)(?:[.!](?=\s|$)|\n|$)\s*([\s\S]*)$/.exec(text) ?? [];
  const title = titles.get(alert.klass);
  if (title && (first === "" || first.length > 90 || first.endsWith(":"))) {
    return { title: withoutJargon(sentenceCase(title)), text };
  }
  return { title: first || "TrueNAS alert", text: rest || undefined };
}
