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
    ...shownTasks.map(({ sameAs, ...task }) => ({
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

/** Names what an alert is about: the failed task by its id or name, otherwise the alert itself. */
function truenasKey(alert: AlertReply): string {
  const args = (alert.args ?? {}) as { id?: number; name?: string };
  switch (alert.klass) {
    case "SnapshotFailed":
    case "ReplicationFailed":
      return `${alert.klass}/${args.name}`;
    case "CloudBackupTaskFailed":
    case "CloudSyncTaskFailed":
      return `${alert.klass}/${args.id}`;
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
