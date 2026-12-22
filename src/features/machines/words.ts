import type { SystemDisk, SystemUpdates } from "../../core/types.ts";

const together = new Intl.ListFormat("en-GB", { type: "conjunction" });

/** "Frigate and Duplicati" */
export const joinNames = (names: string[]) => together.format(names);

/** What to stop before a machine can go. Many names would only be a wall of text. */
export function whatToStop(apps: { name: string }[]): string {
  if (apps.length > 3) return `${apps.length} apps run on it. Stop them first.`;
  const names = apps.map(({ name }) => name);
  return `Stop ${joinNames(names.toSorted((a, b) => a.localeCompare(b)))} first.`;
}

/** "14 updates, 3 for security" */
export function countUpdates({
  count,
  securityCount,
}: Pick<SystemUpdates, "count" | "securityCount">): string {
  const all = `${count} ${count === 1 ? "update" : "updates"}`;
  if (securityCount === 0) return all;
  if (securityCount < count) return `${all}, ${securityCount} for security`;
  return count === 1 ? `${all} for security` : `${all}, all for security`;
}

/** How long a disk has been running in total, for example "3.4 years". */
export function formatHoursOn(hours: number): string {
  const count = (value: number, unit: string) =>
    `${value} ${unit}${value === 1 ? "" : "s"}`;
  if (hours < 48) return count(Math.round(hours), "hour");
  const days = hours / 24;
  if (days < 365) return count(Math.round(days), "day");
  return count(Number((days / 365.25).toFixed(1)), "year");
}

export const testNames = {
  short: "Short test",
  long: "Long test",
  other: "Test",
} satisfies Record<NonNullable<SystemDisk["selfTest"]>["length"], string>;

/** How a test ended that doesn't run anymore. */
export function describeTest({
  length,
  passed,
}: NonNullable<SystemDisk["selfTest"]>): string {
  const result =
    passed === undefined ? "didn't finish" : passed ? "passed" : "failed";
  return `${testNames[length]} ${result}`;
}
