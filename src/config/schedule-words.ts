const dayNames = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

/** Puts a schedule with the five fields of cron into words, for example "Every day at 04:00". */
export function describeSchedule(schedule: string): string {
  const text = schedule.trim();
  const other = `On its own schedule (${text})`;
  const [minute, hour, day, month, weekday, more] = text.split(/\s+/);
  if (!minute || !hour || !day || month !== "*" || !weekday || more) {
    return other;
  }
  const everyDay = day === "*" && weekday === "*";
  const minuteStep = /^(?:\*|0)\/(\d+)$/.exec(minute)?.[1];
  if (minuteStep && hour === "*" && everyDay) {
    // The steps begin anew with each hour, so others aren't equally long.
    return 60 % Number(minuteStep) === 0 ? every(minuteStep, "minute") : other;
  }
  if (!/^\d+$/.test(minute)) return other;
  const hourStep = /^(?:\*|0)\/(\d+)$/.exec(hour)?.[1];
  if (hourStep && 24 % Number(hourStep) !== 0) return other;
  if (everyDay && (hour === "*" || hourStep)) {
    const hours = every(hourStep ?? "1", "hour");
    if (minute === "0") return hours;
    return `${hours}, ${minute} ${Number(minute) === 1 ? "minute" : "minutes"} past`;
  }
  if (!/^\d+(,\d+)*$/.test(hour)) return other;

  const times = joinWords(
    hour
      .split(",")
      .map((one) => `${one.padStart(2, "0")}:${minute.padStart(2, "0")}`),
  );
  if (everyDay) return `Every day at ${times}`;
  if (day === "*") {
    const days = weekdays(weekday);
    return days ? `${days} at ${times}` : other;
  }
  return weekday === "*" && /^\d+(,\d+)*$/.test(day)
    ? `Every month on day ${joinWords(day.split(","))} at ${times}`
    : other;
}

const every = (step: string, unit: string) =>
  Number(step) === 1 ? `Every ${unit}` : `Every ${step} ${unit}s`;

function weekdays(field: string): string | undefined {
  // Sunday is 0 or 7.
  const number = (value: string) => {
    const index = dayNames.findIndex(
      (name) => name.slice(0, 3).toUpperCase() === value.toUpperCase(),
    );
    if (index >= 0) return index;
    return /^[0-7]$/.test(value) ? Number(value) % 7 : undefined;
  };
  const days: number[] = [];
  for (const part of field.split(",")) {
    if (part === "0-7") return "Every day";
    const [from, to = from, ...more] = part.split("-").map(number);
    if (from === undefined || to === undefined || more.length > 0) {
      return undefined;
    }
    days.push(from);
    for (let day = from; day !== to;) days.push((day = (day + 1) % 7));
  }
  const list = [...new Set(days)].sort((a, b) => a - b).join();
  if (list === "0,1,2,3,4,5,6") return "Every day";
  if (list === "1,2,3,4,5") return "On weekdays";
  if (list === "0,6") return "On weekends";
  return `Every ${joinWords([...new Set(days)].map((day) => dayNames[day]!))}`;
}

const joinWords = (words: string[]) =>
  new Intl.ListFormat("en-GB").format(words);
