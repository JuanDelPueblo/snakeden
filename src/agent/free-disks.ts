import type { Run } from "./run.ts";

/** A file system on a disk that somebody has plugged in. Nothing uses it. */
export type FreeDisk = { uuid: string; name: string; sizeBytes: number };

type Entry = {
  /** Such as "disk", "part" or "rom". */
  type?: string | null;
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
  "NAME,TYPE,UUID,FSTYPE,LABEL,MODEL,SIZE,HOTPLUG,RM,TRAN,PARTTYPE,MOUNTPOINTS",
];

export async function readFreeDisks(run: Run): Promise<FreeDisk[]> {
  const all = await readPluggedIn(run);
  return all.flatMap(({ uuid, name, sizeBytes, format, isMounted }) =>
    uuid && usable.includes(format ?? "") && !isMounted
      ? [{ uuid, name, sizeBytes }]
      : [],
  );
}

/** A file system on a disk that somebody has plugged in, or the disk itself when it has none at all. */
export type PluggedIn = {
  uuid?: string;
  name: string;
  sizeBytes: number;
  /** Such as "exfat". */
  format?: string;
  isMounted: boolean;
  /** The machine itself runs from this disk. */
  isOfSystem: boolean;
};

export async function readPluggedIn(run: Run): Promise<PluggedIn[]> {
  const { code, out, error } = await run(command, { timeoutMs: 20_000 });
  if (code !== 0) throw new Error(`lsblk failed: ${error}`);
  const { blockdevices } = JSON.parse(out) as { blockdevices: Entry[] };
  // Drives for DVDs and empty readers for cards aren't disks.
  const isDisk = ({ type, size }: Entry) =>
    type !== "rom" && String(size) !== "0";
  return blockdevices.filter(isDisk).flatMap((disk) => {
    const all = withParts(disk);
    const isOfSystem = all.some(({ mountpoints = [] }) =>
      mountpoints.some((place) => place && ofSystem.includes(place)),
    );
    const formatted = all.filter(
      ({ fstype, parttype }) => fstype && !forStarting.includes(parttype ?? ""),
    );
    return (formatted.length > 0 ? formatted : [disk])
      .filter((entry) => isPluggedIn(entry) || isPluggedIn(disk))
      .map(({ uuid, fstype, label, size, mountpoints = [] }) => ({
        ...(uuid && { uuid }),
        ...(fstype && { format: fstype }),
        name: label?.trim() || disk.model?.trim() || "Disk without a name",
        sizeBytes: Number(size) || 0,
        isMounted: mountpoints.some(Boolean),
        isOfSystem,
      }));
  });
}

const ofSystem = ["/", "/boot", "/etc", "/sysroot", "/usr", "/var"];

const withParts = (entry: Entry): Entry[] => [
  entry,
  ...(entry.children ?? []).flatMap(withParts),
];

/**
 * The other disks belong to the machine. HOTPLUG alone isn't enough, because it comes from the firmware
 * of the computer, and many don't say anything about their ports for USB.
 */
const isPluggedIn = ({ hotplug, rm, tran }: Entry) =>
  // Some versions write this as "1".
  [hotplug, rm].some((one) => one === true || one === "1") || tran === "usb";
