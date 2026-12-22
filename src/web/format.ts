import type { Usage, Vm } from "@/core/types.ts";

/** The device's own English if it has one, so that times look the way the person is used to. */
const locale = navigator.language?.startsWith("en") ? navigator.language : "en";

const byteUnits = ["byte", "kilobyte", "megabyte", "gigabyte", "terabyte"];

/** Counts in thousands, like the label on a disk: 4_000_000_000_000 is "4 TB". */
export function formatBytes(bytes: number): string {
  return formatSize(bytes, 1000);
}

/** Memory is sold in steps of 1024: a machine with 32 GB has 34_359_738_368 bytes. */
export function formatMemory(bytes: number): string {
  return formatSize(bytes, 1024);
}

function formatSize(bytes: number, base: number): string {
  let value = bytes;
  let step = 0;
  while (value >= base && step < byteUnits.length - 1) {
    value /= base;
    step += 1;
  }
  if (step === 0) return `${Math.round(value)} B`;
  return new Intl.NumberFormat(locale, {
    style: "unit",
    unit: byteUnits[step],
    unitDisplay: "short",
    maximumFractionDigits: value < 10 ? 1 : 0,
  }).format(value);
}

/** For example "2 processors, 4 GB of memory". */
export function formatVmSize({
  cpus,
  memoryBytes,
}: Pick<Vm, "cpus" | "memoryBytes">): string {
  return `${cpus} ${cpus === 1 ? "processor" : "processors"}, ${formatMemory(memoryBytes)} of memory`;
}

/** From 0 to 1, as a whole percentage. */
export function formatPercent(share: number): string {
  return new Intl.NumberFormat(locale, { style: "percent" }).format(share);
}

export function share({ usedBytes, totalBytes }: Usage): number {
  return totalBytes > 0 ? Math.min(usedBytes / totalBytes, 1) : 0;
}

export function formatDate(iso: string): string {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(iso));
}

export function formatTime(iso: string): string {
  return new Intl.DateTimeFormat(locale, { timeStyle: "short" }).format(
    new Date(iso),
  );
}

/**
 * A schedule comes in words with a time such as "03:00". This writes the time the way every other one
 * on the page looks.
 */
export function formatSchedule(schedule: string): string {
  return schedule.replace(/\b([01]\d|2[0-3]):([0-5]\d)\b/g, (time) =>
    formatTime(`2000-01-01T${time}`),
  );
}

/** Whole days from one to the other by the calendar, whatever the time of day. */
function daysBetween(from: number, to: number): number {
  const midnight = (time: number) => new Date(time).setHours(0, 0, 0, 0);
  // A day in which the clocks change has 23 or 25 hours.
  return Math.round((midnight(to) - midnight(from)) / 86_400_000);
}

/** A heading for everything on one day: "Today", "Yesterday" or "Sunday 20 December". */
export function formatDay(at: number, now: number): string {
  const days = daysBetween(at, now);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  const sameYear = new Date(at).getFullYear() === new Date(now).getFullYear();
  return new Intl.DateTimeFormat(locale, {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: sameYear ? undefined : "numeric",
  }).format(at);
}

/** When something is going to happen: "in 12 min", "tomorrow at 03:00" or "on Sunday at 05:00". */
export function formatUpcoming(at: number, now: number): string {
  if (at <= now) return "any moment";
  if (at - now < 3_600_000) return formatRelative(at, now);
  const days = daysBetween(now, at);
  const time = formatTime(new Date(at).toISOString());
  if (days === 0) return `today at ${time}`;
  if (days === 1) return `tomorrow at ${time}`;
  const day = new Intl.DateTimeFormat(
    locale,
    days < 7 ? { weekday: "long" } : { day: "numeric", month: "long" },
  ).format(at);
  return `on ${day} at ${time}`;
}

const spans = [
  ["day", 86_400_000],
  ["hour", 3_600_000],
  ["minute", 60_000],
] as const;

/** "just now", "5 min ago", "in 3 hr" or "yesterday". */
export function formatRelative(at: number, now: number): string {
  const difference = at - now;
  for (const [unit, length] of spans) {
    if (Math.abs(difference) >= length) {
      const count =
        unit === "day" ? daysBetween(now, at) : Math.trunc(difference / length);
      return new Intl.RelativeTimeFormat("en-GB", {
        numeric: "auto",
        style: "short",
      }).format(count, unit);
    }
  }
  return difference > 0 ? "in a moment" : "just now";
}

/** The two largest units, for example "3 days 4 hr" or "12 sec". */
export function formatDuration(milliseconds: number): string {
  let rest = Math.max(milliseconds, 0);
  const parts: string[] = [];
  for (const [unit, length] of [...spans, ["second", 1000] as const]) {
    const count = Math.floor(rest / length);
    rest -= count * length;
    if (count > 0 && parts.length < 2) {
      parts.push(
        new Intl.NumberFormat("en", {
          style: "unit",
          unit,
          unitDisplay: "short",
        }).format(count),
      );
    }
  }
  return parts.join(" ") || "under a second";
}
