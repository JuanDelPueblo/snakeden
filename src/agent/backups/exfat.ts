import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { Run } from "../run.ts";

/** Large disks with many files take a while. */
const longestMs = 6 * 3_600_000;

/**
 * Looks for errors in an exFAT, and changes nothing. A repair can empty or delete files of somebody else,
 * so only a person decides about one.
 *
 * The check stops at the first error of each file, and then doesn't see whether its other parts are shared
 * with another file. So any error at all counts for the whole disk. Without one, every part of every file
 * was compared, and nothing new can land on what is there.
 */
export async function findErrors(
  device: string,
  { run, signal }: { run: Run; signal?: AbortSignal },
): Promise<"none" | "errors" | "unknown"> {
  let answer;
  try {
    answer = await run(["fsck.exfat", "-n", device], {
      timeoutMs: longestMs,
      ...(signal && { signal }),
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "unknown";
    throw error;
  }
  const { code, out, error } = answer;
  const errors = `${out}\n${error}`
    .split("\n")
    .filter((line) => /^\s*ERROR|failed/i.test(line));
  if (code === 0 && errors.length === 0) return "none";
  const shown = errors.slice(0, 5).join("\n");
  console.error(`fsck.exfat found errors on ${device} (${code}):\n${shown}`);
  return "errors";
}

/**
 * Whether it's exFAT, and whether that has a note that nobody has closed it. exFAT has no journal. When a
 * disk was pulled out, it can take space for free that has files in it, and whoever writes there destroys
 * them. Undefined for other file systems, and for one that is mounted elsewhere, which Linux knows better.
 */
export async function readExfat(
  device: string,
): Promise<{ isLeftOpen: boolean } | undefined> {
  const start = Buffer.alloc(512);
  try {
    // The second one fails while it's mounted.
    const file = await open(device, constants.O_RDONLY | constants.O_EXCL);
    try {
      await file.read(start, 0, start.length, 0);
    } finally {
      await file.close();
    }
  } catch {
    // When there is something wrong, to mount it fails as well, and says why.
    return undefined;
  }
  if (start.toString("latin1", 3, 11) !== "EXFAT   ") return undefined;
  return { isLeftOpen: (start.readUInt16LE(106) & 2) !== 0 };
}
