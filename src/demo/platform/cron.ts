const minute = 60_000;
const day = 24 * 60 * minute;
const months = "JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC".split(" ");
const weekdays = "SUN MON TUE WED THU FRI SAT".split(" ");
/** The lowest and the highest number of each field, and the names that some of them have. */
const fields: { from: number; to: number; names?: string[] }[] = [
  { from: 0, to: 59 },
  { from: 0, to: 23 },
  { from: 1, to: 31 },
  { from: 1, to: 12, names: months },
  { from: 0, to: 7, names: weekdays },
];
/** 29 February can be eight years away. */
const mostDays = 8 * 366 + 1;

function readField(text: string, index: number): Set<number> {
  const { from, to, names = [] } = fields[index]!;
  const numberOf = (name: string) => {
    const place = names.indexOf(name);
    const number = place < 0 ? Number(name) : place + from;
    if (!(number >= from && number <= to)) throw new Error("Out of range");
    return number;
  };
  const all = new Set<number>();
  for (const part of text.split(",")) {
    const [, first, last, step] =
      /^(\*|\d+|[A-Z]{3})(?:-(\d+|[A-Z]{3}))?(?:\/(\d+))?$/.exec(part) ?? [];
    if (!first || Number(step) === 0) throw new Error("This isn't a schedule.");
    const start = first === "*" ? from : numberOf(first);
    const isOpen = first === "*" || (step && !last);
    const end = last ? numberOf(last) : isOpen ? to : start;
    if (end < start) throw new Error("This isn't a schedule.");
    for (let one = start; one <= end; one += Number(step ?? 1)) all.add(one);
  }
  return all;
}

/** What the clocks show at a moment, as if it was UTC. */
function wallOf(at: number, tz?: string): number {
  if (!tz) return at - new Date(at).getTimezoneOffset() * minute;
  const parts = new Intl.DateTimeFormat("en", {
    ...{ timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric" },
    ...{ day: "numeric", hour: "numeric", minute: "numeric" },
  }).formatToParts(at);
  const read = (type: string) =>
    Number(parts.find((part) => part.type === type)!.value);
  return Date.UTC(
    ...([read("year"), read("month") - 1, read("day")] as const),
    ...([read("hour"), read("minute")] as const),
  );
}

/** The way back. A time that the clocks skip in spring comes an hour later. */
function momentOf(wall: number, tz?: string): number {
  const offsetAt = (at: number) => wallOf(at, tz) - at;
  return wall - offsetAt(wall - offsetAt(wall));
}

/** The next time of a schedule, or null for a day that never comes. Throws when it isn't one. */
export function parseCron(
  text: string,
  after: Date | number = Date.now(),
  { tz }: { tz?: string } = {},
): Date | null {
  const parts = text.trim().toUpperCase().split(/\s+/);
  if (parts.length !== 5) throw new Error("This isn't a schedule.");
  const [minutes, hours, days, monthly, weekly] = parts.map(readField) as [
    ...[Set<number>, Set<number>, Set<number>, Set<number>, Set<number>],
  ];
  // Whole minutes, also for zones that were once off by some seconds.
  const now = Math.floor(Number(after) / minute) * minute;
  const wall = wallOf(now, tz);
  const isDay = (date: Date) => {
    if (!monthly.has(date.getUTCMonth() + 1)) return false;
    const weekday = date.getUTCDay();
    const isWeekday = weekly.has(weekday) || (weekday === 0 && weekly.has(7));
    const isDate = days.has(date.getUTCDate());
    // With both, one of them is enough.
    return parts[2] !== "*" && parts[4] !== "*"
      ? isDate || isWeekday
      : isDate && isWeekday;
  };
  const today = Math.floor(wall / day) * day;
  for (let count = 0; count < mostDays; count++) {
    const date = today + count * day;
    if (!isDay(new Date(date))) continue;
    for (const hour of [...hours].toSorted((a, b) => a - b)) {
      for (const one of [...minutes].toSorted((a, b) => a - b)) {
        const next = date + (hour * 60 + one) * minute;
        if (next > wall) return new Date(momentOf(next, tz));
      }
    }
  }
  return null;
}
