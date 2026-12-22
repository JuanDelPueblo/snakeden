import type { Types } from "komodo_client";
import type { Automation } from "../../core/types.ts";
import { readableName } from "./labels.ts";

type ListItem = Types.ProcedureListItem | Types.ActionListItem;
type Full = Types.Procedure | Types.Action;

/** The id is "procedure/<name>" or "action/<name>", which `runAutomation` takes apart again. */
export function translateAutomations(
  kind: "procedure" | "action",
  items: ListItem[],
  /** The same ones with their settings, which the list leaves out. */
  full: Full[],
): Automation[] {
  return items
    .filter(({ template }) => !template)
    .map(({ id, name, info }) => {
      const { description, config } =
        full.find(({ _id }) => _id?.$oid === id) ?? {};
      return {
        id: `${kind}/${name}`,
        name: readableName(name),
        description: description || undefined,
        running: info.state === "Running",
        schedule:
          config?.schedule && config.schedule_enabled
            ? describeSchedule(
                config.schedule,
                config.schedule_format === "Cron",
              )
            : undefined,
        nextRunAt: isoDate(info.next_scheduled_run),
        // Komodo gives the time of the last run whether it worked or not, unlike its docs say.
        lastRun: info.last_run_at
          ? {
              at: new Date(info.last_run_at).toISOString(),
              succeeded: info.state !== "Failed",
            }
          : undefined,
        disruptive: config && "stages" in config && isDisruptive(config),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** What an action does is a script, so only the steps of a procedure tell. */
function isDisruptive({ stages = [] }: Types.ProcedureConfig): boolean {
  return stages
    .filter(({ enabled }) => enabled)
    .flatMap(({ executions = [] }) => executions)
    .some(
      ({ enabled, execution }) =>
        enabled &&
        /Deploy|Destroy|Stop|Restart|Pause|Prune|Delete|Remove|RunSync|AutoUpdate/.test(
          execution.type,
        ),
    );
}

function isoDate(timestamp: number | null | undefined) {
  return timestamp ? new Date(timestamp).toISOString() : undefined;
}

const dayNames = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

/**
 * Puts the common schedules into words. Komodo's schedules start with seconds. An English one is
 * already words.
 */
export function describeSchedule(schedule: string, isCron: boolean): string {
  const text = schedule.trim();
  if (!isCron) return text.charAt(0).toUpperCase() + text.slice(1);

  const other = `On its own schedule (${text})`;
  const [second, minute, hour, day, month, weekday, more] = text
    .replaceAll("?", "*")
    .split(/\s+/);
  if (second !== "0" || !minute || !hour || month !== "*" || more) return other;

  const everyDay = day === "*" && weekday === "*";
  const minuteStep = minute.match(/^(?:\*|0)\/(\d+)$/)?.[1];
  if (minuteStep && hour === "*" && everyDay) {
    return every(minuteStep, "minute");
  }
  if (!/^\d+$/.test(minute)) return other;
  const hourStep = hour.match(/^(?:\*|0)\/(\d+)$/)?.[1];
  if (everyDay && (hour === "*" || hourStep)) {
    const hours = every(hourStep ?? "1", "hour");
    if (minute === "0") return hours;
    return `${hours}, ${minute} ${Number(minute) === 1 ? "minute" : "minutes"} past`;
  }
  if (!/^\d+(,\d+)*$/.test(hour)) return other;

  const times = joinWords(
    hour
      .split(",")
      .map((h) => `${h.padStart(2, "0")}:${minute.padStart(2, "0")}`),
  );
  if (everyDay) return `Every day at ${times}`;
  if (day === "*") {
    const days = weekdays(weekday!);
    return days ? `${days} at ${times}` : other;
  }
  if (weekday === "*" && /^\d+(,\d+)*$/.test(day!)) {
    const days = joinWords(day!.split(","));
    return `Every month on day ${days} at ${times}`;
  }
  return other;
}

const every = (step: string, unit: string) =>
  Number(step) === 1 ? `Every ${unit}` : `Every ${step} ${unit}s`;

function weekdays(field: string): string | undefined {
  // Komodo counts Sunday as 0 or 7.
  const number = (value: string) => {
    const index = dayNames.findIndex(
      (name) => name.slice(0, 3).toUpperCase() === value.toUpperCase(),
    );
    return index >= 0 ? index : /^[0-7]$/.test(value) ? Number(value) % 7 : -1;
  };
  const days: number[] = [];
  for (const part of field.split(",")) {
    const [from, to] = part.split("-").map(number);
    if (from === undefined || from < 0 || (to !== undefined && to < 0)) {
      return undefined;
    }
    days.push(from);
    for (let day = from; to !== undefined && day !== to;) {
      day = (day + 1) % 7;
      days.push(day);
    }
  }
  const list = [...new Set(days)].sort((a, b) => a - b).join();
  if (list === "1,2,3,4,5") return "On weekdays";
  if (list === "0,6") return "On weekends";
  return `Every ${joinWords(days.map((day) => dayNames[day]!))}`;
}

function joinWords(words: string[]): string {
  return words.length < 2
    ? words.join("")
    : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;
}
