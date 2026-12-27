import type { Usage, Vm } from "@/core/types.ts";

/** The device's own English if it has one, so that times look the way the person is used to. */
const locale = navigator.language?.startsWith("en") ? navigator.language : "en";

const byteUnits = ["byte", "kilobyte", "megabyte", "gigabyte", "terabyte"];

/** Counts in thousands, like the label on a disk: 4_000_000_000_000 is "4 TB". */
export function formatBytes(bytes: number, precise = false): string {
  return formatSize(bytes, 1000, precise);
}

/** Memory is sold in steps of 1024: a machine with 32 GB has 34_359_738_368 bytes. */
export function formatMemory(bytes: number, precise = false): string {
  return formatSize(bytes, 1024, precise);
}

/** True when ordinary rounding would make a nearly full drive look full. */
export function needsCapacityPrecision(
  { usedBytes, totalBytes }: Usage,
  memory = false,
): boolean {
  if (usedBytes === totalBytes) return false;
  const base = memory ? 1024 : 1000;
  return formatSize(usedBytes, base) === formatSize(totalBytes, base);
}

/** Add precision when ordinary rounding would make a nearly full drive look full. */
export function formatCapacity(usage: Usage, memory = false) {
  const base = memory ? 1024 : 1000;
  const precise = needsCapacityPrecision(usage, memory);
  return {
    used: formatSize(usage.usedBytes, base, precise),
    total: formatSize(usage.totalBytes, base, precise),
  };
}

function formatSize(bytes: number, base: number, precise = false): string {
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
    maximumFractionDigits: precise ? 2 : value < 10 ? 1 : 0,
  }).format(value);
}

/** For example "2 threads, 4 GB of memory". */
export function formatVmSize({
  cpus,
  memoryBytes,
}: Pick<Vm, "cpus" | "memoryBytes">): string {
  return `${cpus} ${cpus === 1 ? "thread" : "threads"}, ${formatMemory(memoryBytes)} of memory`;
}

/** From 0 to 1, as a whole percentage. */
export function formatPercent(share: number): string {
  return new Intl.NumberFormat(locale, { style: "percent" }).format(share);
}

/** For example "0.4 cores". */
export function formatCores(cores: number): string {
  const text = new Intl.NumberFormat(locale, {
    maximumFractionDigits: 1,
  }).format(cores);
  return `${text} ${text === "1" ? "core" : "cores"}`;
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

// A backup and a retry can finish in the same minute.
const recoveryTime = new Intl.DateTimeFormat(locale, {
  dateStyle: "medium",
  timeStyle: "medium",
});
export const formatRecoveryTime = (iso: string): string =>
  recoveryTime.format(new Date(iso));

/** Only the day, with its year. */
export const formatFullDay = (iso: string): string =>
  new Intl.DateTimeFormat(locale, { dateStyle: "long" }).format(new Date(iso));

export function formatTime(iso: string): string {
  return new Intl.DateTimeFormat(locale, { timeStyle: "short" }).format(
    new Date(iso),
  );
}

const minutesInDay = 24 * 60;
const weekdays = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];
/** "3am", "3:30 PM" or "03:00" */
const timeInText =
  /\b(\d{1,2})(?::([0-5]\d))?\s*([ap]m)\b|\b([01]\d|2[0-3]):([0-5]\d)\b/gi;

function minutesOf([, hour12, minute12, half, hour, minute]: string[]): number {
  if (!half) return Number(hour) * 60 + Number(minute);
  const afternoon = half.toLowerCase() === "pm" ? 12 : 0;
  return ((Number(hour12) % 12) + afternoon) * 60 + Number(minute12 ?? 0);
}

const wrap = (minutes: number, length: number) =>
  ((minutes % length) + length) % length;

/**
 * A schedule comes in words, with times by the clock of the server that runs it. This writes them the
 * way every other time on the page looks, and by the clock of this device: the next run is one moment
 * that both agree on, so it tells how far the clocks are apart. Where the words can't be moved to
 * another day or there are several times, it says whose clock it is.
 */
export function formatSchedule(
  schedule: string,
  nextRunAt?: string,
  /** Of this device from UTC, in minutes. */
  offset = nextRunAt ? -new Date(nextRunAt).getTimezoneOffset() : 0,
): string {
  const times = [...schedule.matchAll(timeInText)].map(minutesOf);
  const write = (shift: number) =>
    schedule.replace(timeInText, (...match) => {
      const time = wrap(minutesOf(match) + shift, minutesInDay);
      const [hour, minute] = [Math.floor(time / 60), time % 60];
      const two = (value: number) => String(value).padStart(2, "0");
      return formatTime(`2000-01-01T${two(hour)}:${two(minute)}`);
    });
  const [time] = times;
  if (!nextRunAt || time === undefined) return write(0);

  const next = Math.floor(Date.parse(nextRunAt) / 60_000);
  if (times.includes(wrap(next + offset, minutesInDay))) return write(0);
  const byServer = `${write(0)}, server time`;
  if (times.length > 1) return byServer;

  // No clock is more than half a day away from UTC, except on a few islands.
  const half = minutesInDay / 2;
  const serverOffset = wrap(time - next + half, minutesInDay) - half;
  const dayOf = (away: number) => Math.floor((next + away) / minutesInDay);
  const days = dayOf(offset) - dayOf(serverOffset);
  const text = write(offset - serverOffset);
  if (days === 0 || /^every day\b/i.test(schedule)) return text;
  const day = new RegExp(`\\b(${weekdays.join("|")})\\b`, "gi");
  if (!day.test(schedule)) return byServer;
  return text.replace(day, (name) => {
    const index = weekdays.findIndex(
      (one) => one.toLowerCase() === name.toLowerCase(),
    );
    return weekdays[wrap(index + days, 7)]!;
  });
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

/** The largest units, for example "3 days 4 hr" or "12 sec". */
export function formatDuration(milliseconds: number, most = 2): string {
  let rest = Math.max(milliseconds, 0);
  const parts: string[] = [];
  for (const [unit, length] of [...spans, ["second", 1000] as const]) {
    const count = Math.floor(rest / length);
    rest -= count * length;
    if (count > 0 && parts.length < most) {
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
