import type { Pool } from "@/core/types.ts";

const numbers = ["no", "one", "two", "three"];

/** What happens to the data if a disk fails now. A pool that has failed already has no answer. */
export function describeSafety(
  pool: Pick<Pool, "condition" | "toleratesFailures" | "disks">,
): string | undefined {
  const { condition, toleratesFailures: count, disks } = pool;
  if (condition === "failed" || condition === "unknown") return undefined;
  const more = disks.some((disk) => disk.condition === "failed");
  if (count === 0) {
    return more
      ? "Loses data if another disk fails"
      : "Loses data if a disk fails";
  }
  const number = numbers[count] ?? count;
  return `Survives ${number} ${more ? "more " : ""}failed ${count === 1 ? "disk" : "disks"}`;
}

export type Content = Pool["contents"][number];

/** What takes the space, so that the entries add up to all that is used. */
export function completeContents({ contents, usage }: Pool): Content[] {
  const named = contents.reduce((sum, { bytes }) => sum + bytes, 0);
  const rest = usage.usedBytes - named;
  // Less than that is rounding.
  return rest > usage.usedBytes / 100
    ? [...contents, { label: "Everything else", bytes: rest }]
    : contents;
}
