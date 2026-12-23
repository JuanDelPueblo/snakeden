import type { Run } from "./run.ts";

export type Usage = { usedBytes: number; totalBytes: number };

/** With hardly any room for its own records, btrfs refuses to write although there is room for files. */
const leastForRecords = (totalBytes: number) =>
  Math.min(256 * 1024 ** 2, totalBytes / 100);

/**
 * How full a file system is. Undefined for one without a size. In processes of their own, because a broken
 * disk can stop whoever asks for good.
 */
export async function readSpace(
  run: Run,
  path: string,
): Promise<Usage | undefined> {
  const { out } = await run(
    ["stat", "-f", "-c", "%S %b %f %a %T", "--", path],
    { timeoutMs: 5_000 },
  );
  const [size, blocks, free, available, type] = out.trim().split(" ");
  const isKnown = Number(blocks) > 0;
  if (type === "btrfs") {
    const own = await run(["btrfs", "filesystem", "usage", "-b", path], {
      timeoutMs: 10_000,
    }).catch(() => undefined);
    const most = isKnown ? Number(available) * Number(size) : Infinity;
    const usage = own?.code === 0 ? readBtrfs(own.out, most) : undefined;
    if (usage) return usage;
  }
  if (!isKnown) return undefined;
  const used = Number(blocks) - Number(free);
  // As df does it: what is kept for root is neither used nor available.
  return {
    usedBytes: used * Number(size),
    totalBytes: (used + Number(available)) * Number(size),
  };
}

/**
 * What `btrfs filesystem usage -b` says. Linux itself only gives a guess for btrfs, and that knows nothing
 * of the records of the file system, which have a part of the disk for themselves. But btrfs counts space
 * that it can never use, for example when two disks with copies of each other differ in size. So the
 * smaller number is right, and `most` is the one of Linux.
 */
export function readBtrfs(text: string, most = Infinity): Usage | undefined {
  const number = (pattern: RegExp) => Number(pattern.exec(text)?.[1] ?? NaN);
  const size = number(/Device size:\s+(\d+)/);
  const copies = number(/Data ratio:\s+([\d.]+)/);
  const linux = number(/Free \(statfs, df\):\s+(\d+)/);
  const files = Math.min(
    ...[number(/Free \(estimated\):\s+(\d+)/), most],
    ...(Number.isNaN(linux) ? [] : [linux]),
  );
  const [, kept, used] = /^Metadata,.*Size:(\d+), Used:(\d+)/m.exec(text) ?? [];
  const recordRoom =
    Number(kept) -
    Number(used) -
    number(/Global reserve:\s+(\d+)/) +
    number(/Device unallocated:\s+(\d+)/) /
      number(/Metadata ratio:\s+([\d.]+)/);
  if (!(size > 0) || !(copies > 0) || Number.isNaN(files)) return undefined;
  const totalBytes = Math.round(size / copies);
  const free =
    recordRoom < leastForRecords(totalBytes)
      ? Math.min(files, Math.max(recordRoom, 0))
      : files;
  return {
    usedBytes: Math.max(totalBytes - Math.round(free), 0),
    totalBytes,
  };
}

const gigabyte = 1e9;
/**
 * Whether it's time to remove what is only kept in case somebody wants it. The den warns a little later,
 * so most of the time nobody has to do anything. `isCleaning` asks for some more, so that it doesn't begin
 * again soon.
 */
export function isTight(
  { usedBytes, totalBytes }: Usage,
  isCleaning = false,
): boolean {
  const free = totalBytes - usedBytes;
  const more = isCleaning ? 1.25 : 1;
  return free < 0.12 * more * totalBytes && free < 60 * more * gigabyte;
}
