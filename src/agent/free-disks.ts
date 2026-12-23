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
  rm?: boolean | string | null;
  tran?: string | null;
  parttype?: string | null;
  mountpoints?: (string | null)[];
  children?: Entry[];
};

/**
 * Those that backups can be written to. FAT32 and ext2 have no journal, as exFAT, and nobody checks them
 * here before something new could land on other files.
 */
export const usable = ["ext3", "ext4", "xfs", "btrfs", "exfat"];
/** Computers start from partitions of this kind. Macs make a small one on every disk. */
const forStarting = ["c12a7328-f81f-11d2-ba4b-00a0c93ec93b", "0xef"];
const command = [
  ...["lsblk", "--json", "--bytes", "--output"],
  "NAME,UUID,FSTYPE,LABEL,MODEL,SIZE,HOTPLUG,RM,TRAN,PARTTYPE,MOUNTPOINTS",
];

export async function readFreeDisks(run: Run): Promise<FreeDisk[]> {
  const { code, out, error } = await run(command, { timeoutMs: 20_000 });
  if (code !== 0) throw new Error(`lsblk failed: ${error}`);
  const { blockdevices } = JSON.parse(out) as { blockdevices: Entry[] };
  return blockdevices.flatMap((entry) => freeIn(entry, entry));
}

/**
 * The other disks belong to the machine. HOTPLUG alone isn't enough, because it comes from the firmware
 * of the computer, and many don't say anything about their ports for USB.
 */
const isPluggedIn = ({ hotplug, rm, tran }: Entry) =>
  // Some versions write this as "1".
  [hotplug, rm].some((one) => one === true || one === "1") || tran === "usb";

function freeIn(entry: Entry, disk: Entry): FreeDisk[] {
  const { uuid, fstype, label, size, parttype, mountpoints = [] } = entry;
  const below = (entry.children ?? []).flatMap((child) => freeIn(child, disk));
  const isFree =
    uuid &&
    usable.includes(fstype ?? "") &&
    !forStarting.includes(parttype ?? "") &&
    (isPluggedIn(entry) || isPluggedIn(disk)) &&
    mountpoints.every((place) => !place);
  if (!isFree) return below;
  const name = label?.trim() || disk.model?.trim() || "Disk without a name";
  return [{ uuid, name, sizeBytes: Number(size) || 0 }, ...below];
}
