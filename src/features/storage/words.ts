import type { MachineBackups, Pool, Share } from "@/core/types.ts";

const numbers = ["no", "one", "two", "three"];

function fileSystemType(type?: string) {
  if (type === "btrfs") return "Btrfs";
  if (type === "exfat") return "exFAT";
  return type?.startsWith("ext") ? type : type?.toUpperCase();
}

export function mountLabel(type?: string, path?: string) {
  const label = fileSystemType(type);
  if (!path) return label;
  return label ? `${label} at ${path}` : `Mounted at ${path}`;
}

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

/** The protocol, by the name that every system has for it. */
export const shareKind = ({ name }: Pick<Share, "name">) =>
  name === undefined ? "NFS" : "SMB";

/** For example "For sam and ada", "For sam, read only" or "For sam and ada, read only for kids". */
export function whoCanOpen({
  clients,
  writers,
}: Pick<Share, "clients" | "writers">): string {
  if (clients.length === 0) return "For nobody";
  const [can, cannot] = [true, false].map((is) =>
    clients.filter((one) => writers.includes(one) === is),
  ) as [string[], string[]];
  if (can.length === 0) return `For ${together.format(clients)}, read only`;
  const all = `For ${together.format(can)}`;
  return cannot.length === 0
    ? all
    : `${all}, read only for ${together.format(cannot)}`;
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
