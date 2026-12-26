import type { BackupTarget } from "../../config/backup.ts";
import type { TargetState } from "./state.ts";
import type { BackupAlert } from "./types.ts";

const minutes = 60_000;
const days = 24 * 60 * minutes;
/** How often a target with good backups gets a test restore in a row. */
const month = 30 * days;
/** How long to wait after a run that went wrong. The last one stays for all others. */
const retries = [10 * minutes, 60 * minutes, 6 * 60 * minutes];

/** When it comes next, as five fields of cron say in the time zone of the machine. */
export function nextOf(schedule: string, after: Date): Date {
  const next = Bun.cron.parse(schedule, after);
  // The checks refuse a day that never comes.
  if (!next) throw new Error(`"${schedule}" never comes.`);
  return next;
}

/** The longest time between two runs next to each other. */
function intervalOf(target: BackupTarget, now: Date): number {
  if (target.kind === "disk") return target.everyDays * days;
  let time = nextOf(target.schedule, now);
  let longest = 0;
  // With a schedule such as "on weekdays", not all are the same.
  for (let i = 0; i < 8; i++) {
    const next = nextOf(target.schedule, time);
    longest = Math.max(longest, next.getTime() - time.getTime());
    time = next;
  }
  return longest;
}

/** A time that can't be true says nothing. The clock was wrong then, or it is now. */
const timeOf = (text: string | undefined, now: Date): number | undefined => {
  const time = Date.parse(text ?? "");
  return Number.isNaN(time) || time > now.getTime() ? undefined : time;
};

/** When a target gets its next backup. Undefined for a disk, which somebody has to plug in. */
export function nextRun(
  target: BackupTarget,
  state: TargetState,
  now: Date,
): Date | undefined {
  const [last] = state.results;
  const endedAt = timeOf(state.endedAt, now);
  if (last?.interrupted) return now;
  // A run that was killed has a beginning without an end.
  const begun = state.startedAt;
  if (begun && begun !== last?.startedAt) return now;
  const isKnown = endedAt !== undefined;
  if (state.endedAt && !isKnown) return now;
  const failures = state.failures ?? 0;
  const retry =
    failures > 0 && isKnown
      ? endedAt + (retries[failures - 1] ?? retries.at(-1)!)
      : Number.POSITIVE_INFINITY;
  if (target.kind === "disk") {
    return failures > 0 ? new Date(retry) : undefined;
  }
  // From the end, or a run that takes longer than a day would follow on itself for ever.
  const since = endedAt ?? timeOf(state.since, now) ?? now.getTime();
  const next = nextOf(target.schedule, new Date(since)).getTime();
  return new Date(Math.min(next, retry));
}

export type DiskPresence = {
  isThere: boolean;
  /** It was plugged in since the last look. */
  isNew: boolean;
};

/** Whether a run has to begin now. */
export function isDue(
  target: BackupTarget,
  state: TargetState,
  now: Date,
  disk?: DiskPresence,
): boolean {
  const next = nextRun(target, state, now);
  if (target.kind !== "disk") return next! <= now;
  if (!disk?.isThere) return false;
  if (disk.isNew || (next && next <= now)) return true;
  if (state.failures) return false;
  // One that always stays plugged in gets its backups too.
  const good = timeOf(state.goodAt, now);
  return good === undefined || now.getTime() - good > target.everyDays * days;
}

/** Whether something that happens every few days has to happen again. */
export function isOld(at: string | undefined, now: Date, age: number): boolean {
  const time = timeOf(at, now);
  return time === undefined || now.getTime() - time >= age;
}

/** Whether the next good backup should be followed by a test restore. */
export function isTestDue(state: TargetState, now: Date): boolean {
  return isOld(state.test?.at, now, month);
}

/** Into how many parts the data is cut, so that all of it is read again in about two months. */
export function partsFor(target: BackupTarget, now: Date): number {
  const between = Math.max(intervalOf(target, now), 7 * days);
  return Math.max(1, Math.round((60 * days) / between));
}

export function alertsFor(
  target: BackupTarget,
  state: TargetState,
  now: Date,
): BackupAlert[] {
  const alerts: BackupAlert[] = [];
  const { name } = target;
  const [last] = state.results;
  if (state.damage) {
    alerts.push({
      kind: "damaged",
      text: `Some backups in "${name}" are damaged, so they can't be trusted. Repair them. A check says: ${state.damage}`,
    });
  }
  const good = timeOf(state.goodAt, now);
  const since = good ?? timeOf(state.since, now) ?? now.getTime();
  const age = now.getTime() - since;
  const old = Math.floor(age / days);
  const ago = `${old} ${old === 1 ? "day" : "days"}`;
  const isLate = target.kind !== "disk" && age > 2 * intervalOf(target, now);
  const lateText = good
    ? `The last good backup in "${name}" is ${ago} old.`
    : `"${name}" has no good backup yet.`;
  let hasFailedBackup = false;
  if ((state.failures ?? 0) >= 2 && last) {
    const parts = [
      `The backup to "${name}" went wrong ${state.failures} times in a row.`,
      last.message,
      // That is why it's late, so nobody has to hear of it twice.
      isLate && lateText,
    ];
    alerts.push({ kind: "failed", text: parts.filter(Boolean).join(" ") });
    hasFailedBackup = true;
  } else if (isLate) alerts.push({ kind: "late", text: lateText });
  if (target.kind === "disk") {
    if (age > target.everyDays * days) {
      alerts.push({
        kind: "away",
        text: good
          ? `The last good backup on "${name}" is ${ago} old. Plug the disk in.`
          : `"${name}" has no good backup yet. Plug the disk in.`,
      });
    }
  }
  if (state.test && !state.test.succeeded) {
    alerts.push({
      kind: "test",
      text: `A test of the backups in "${name}" went wrong. ${state.test.message}`,
    });
  } else if (!hasFailedBackup) {
    const testedAt = timeOf(state.test?.at, now);
    const waitingSince = testedAt ?? timeOf(state.since, now);
    // A disk only gets a backup, and then a test, when somebody plugs it in.
    const every = Math.max(
      month,
      target.kind === "disk"
        ? target.everyDays * days
        : intervalOf(target, now),
    );
    if (
      waitingSince !== undefined &&
      now.getTime() - waitingSince > 2 * every
    ) {
      const testDays = Math.floor((now.getTime() - waitingSince) / days);
      const testAgo = `${testDays} ${testDays === 1 ? "day" : "days"}`;
      alerts.push({
        kind: "test",
        text: testedAt
          ? `The last test of "${name}" is ${testAgo} old.`
          : `"${name}" has no completed test yet.`,
      });
    }
  }
  const { future: backups = [] } = state;
  if (backups.length > 0) {
    alerts.push({
      ...{ kind: "clock", backups },
      text: `Backups in "${name}" are dated in the future, because a clock was wrong when they were made, or this one is wrong now. Check the date of this machine. If it's right, delete those backups. Until then, no old ones are removed.`,
    });
  }
  return alerts;
}
