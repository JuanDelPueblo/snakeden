import type { Run } from "./run.ts";

/** A file system on a disk that somebody has plugged in. Nothing uses it. */
export type FreeDisk = { uuid: string; name: string; sizeBytes: number };

type Entry = {
  uuid?: string | null;
  fstype?: string | null;
  label?: string | null;
  model?: string | null;
  size?: number | string | null;
  hotplug?: boolean | string | null;
  mountpoints?: (string | null)[];
  children?: Entry[];
};

/** Those that Linux can write to and that are worth having backups on. */
const usable = ["ext2", "ext3", "ext4", "xfs", "btrfs", "exfat", "vfat"];
const command = [
  ...["lsblk", "--json", "--bytes", "--output"],
  "NAME,UUID,FSTYPE,LABEL,MODEL,SIZE,HOTPLUG,MOUNTPOINTS",
];

export async function readFreeDisks(run: Run): Promise<FreeDisk[]> {
  const { code, out, error } = await run(command, { timeoutMs: 20_000 });
  if (code !== 0) throw new Error(`lsblk failed: ${error}`);
  const { blockdevices } = JSON.parse(out) as { blockdevices: Entry[] };
  return blockdevices.flatMap((entry) => freeIn(entry, entry));
}

function freeIn(entry: Entry, disk: Entry): FreeDisk[] {
  const { uuid, fstype, label, size, hotplug, mountpoints = [] } = entry;
  const below = (entry.children ?? []).flatMap((child) => freeIn(child, disk));
  const isFree =
    uuid &&
    usable.includes(fstype ?? "") &&
    // The other disks belong to the machine. Some versions write this as "1".
    (hotplug === true || hotplug === "1") &&
    mountpoints.every((place) => !place);
  if (!isFree) return below;
  const name = label?.trim() || disk.model?.trim() || "Disk without a name";
  return [{ uuid, name, sizeBytes: Number(size) || 0 }, ...below];
}
