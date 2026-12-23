/**
 * Whether it is a time that comes again and again, in the five fields of cron: minute, hour, day,
 * month, weekday.
 */
export function isSchedule(text: string): boolean {
  if (text.trim().split(/\s+/).length !== 5) return false;
  try {
    // Null for a day that never comes, such as 31 February.
    return Bun.cron.parse(text) !== null;
  } catch {
    return false;
  }
}

export const scheduleRule = {
  is: isSchedule,
  hint: 'Write five fields for minute, hour, day, month and weekday, such as "0 4 * * *" for every day at 4:00.',
};
