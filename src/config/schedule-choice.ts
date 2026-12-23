/** The schedules that somebody can choose without knowing cron. */
export type ScheduleChoice =
  | { every: "hour"; minute: number }
  | { every: "day"; hour: number; minute: number }
  /** Sunday is 0. */
  | { every: "week"; weekday: number; hour: number; minute: number }
  | { every: "month"; day: number; hour: number; minute: number }
  /** The five fields themselves. */
  | { every: "custom"; fields: string };

export function writeSchedule(choice: ScheduleChoice): string {
  switch (choice.every) {
    case "hour":
      return `${choice.minute} * * * *`;
    case "day":
      return `${choice.minute} ${choice.hour} * * *`;
    case "week":
      return `${choice.minute} ${choice.hour} * * ${choice.weekday}`;
    case "month":
      return `${choice.minute} ${choice.hour} ${choice.day} * *`;
    case "custom":
      return choice.fields.trim().replace(/\s+/g, " ");
  }
}

/** Whatever isn't exactly one of the choices stays as it was written. */
export function readSchedule(schedule: string): ScheduleChoice {
  const fields = schedule.trim().split(/\s+/);
  const [minute, hour, day, month, weekday] = fields.map((field) =>
    /^\d{1,2}$/.test(field) ? Number(field) : field,
  );
  const custom = { every: "custom" as const, fields: schedule };
  if (fields.length !== 5 || month !== "*" || typeof minute !== "number") {
    return custom;
  }
  if (hour === "*") {
    return day === "*" && weekday === "*" ? { every: "hour", minute } : custom;
  }
  if (typeof hour !== "number") return custom;
  if (day === "*" && weekday === "*") return { every: "day", hour, minute };
  if (day === "*" && typeof weekday === "number") {
    return { every: "week", weekday: weekday % 7, hour, minute };
  }
  return typeof day === "number" && weekday === "*"
    ? { every: "month", day, hour, minute }
    : custom;
}
