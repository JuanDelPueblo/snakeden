import type { MachineBackups, Pool, Share } from "@/core/types.ts";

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

/** A folder without a name of its own is called like its last part. */
export const shareName = ({ name, path }: Pick<Share, "name" | "path">) =>
  name ?? path.split("/").at(-1)!;

const together = new Intl.ListFormat("en-GB", { type: "conjunction" });

/** For example "For sam and ada" or "For sam, read only". */
export function whoCanOpen({
  clients,
  isWritable,
}: Pick<Share, "clients" | "isWritable">): string {
  if (clients.length === 0) return "For nobody";
  return `For ${together.format(clients)}${isWritable ? "" : ", read only"}`;
}

/** The newest good copy of everything, on the machine that is the furthest behind. */
export function lastBackup(all: MachineBackups[]): string | undefined {
  const newest = all
    .filter(({ targets }) => targets.length > 0)
    .map(({ targets }) =>
      targets
        .flatMap(({ goodAt }) => goodAt ?? [])
        .toSorted()
        .at(-1),
    );
  if (newest.length === 0 || newest.includes(undefined)) return undefined;
  return newest.toSorted()[0];
}
