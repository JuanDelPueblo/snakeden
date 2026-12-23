/**
 * What a version of SnakeDen's system is called, for example "December 12, 2026" for "20261212", and
 * "December 12, 2026 (2)" for the second one of that day. Any other stays as it is.
 */
export function describeVersion(version: string): string {
  const [, year, month, day, next] =
    /^(20\d\d)(\d\d)(\d\d)(?:\.(\d{1,3}))?$/.exec(version) ?? [];
  if (!year) return version;
  const date = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
  // For example the 31st of a short month.
  if (date.getUTCDate() !== Number(day)) return version;
  const text = new Intl.DateTimeFormat("en-US", {
    ...{ day: "numeric", month: "long", year: "numeric", timeZone: "UTC" },
  }).format(date);
  return next && next !== "0" ? `${text} (${Number(next) + 1})` : text;
}

/** For versions with a date. Newest first. */
export function compareVersions(a: string, b: string): number {
  const [dayA = "", nextA = "0"] = a.split(".");
  const [dayB = "", nextB = "0"] = b.split(".");
  return dayB.localeCompare(dayA) || Number(nextB) - Number(nextA);
}
