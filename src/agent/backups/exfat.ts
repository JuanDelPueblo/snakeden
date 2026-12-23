import { mkdirSync, rmSync } from "node:fs";
import { open, truncate } from "node:fs/promises";
import { join } from "node:path";
import type { Run } from "../run.ts";
import { spareBytesOf } from "./access.ts";

/** Large disks with many files take a while. */
const longestMs = 6 * 3_600_000;
/** Reads a copy in a form without its holes, and answers with one number for all of it. */
const summing = 'set -o pipefail; exfat2img --output - "$1" | sha256sum';

export type ExfatCheck = "good" | "errors" | "no room" | "no programs";

/**
 * Whether nothing new can land on what is on an exFAT. It has no journal, so after somebody has pulled it
 * out, it can take space for free that has files or folders in it.
 *
 * The checking program says that everything is fine in cases where it isn't, and to repair a disk can empty
 * files. So this copies all that the disk knows about its files, lets the program repair the copy, and
 * compares the copy before and after. Any difference is an error. The disk itself is only read.
 */
export async function checkExfat(
  device: string,
  options: {
    run: Run;
    /** For the copy. */
    folder: string;
    signal?: AbortSignal;
  },
): Promise<ExfatCheck> {
  const { folder, signal } = options;
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const copy = join(folder, `exfat-${crypto.randomUUID()}`);
  const call = async (...command: string[]) => {
    const { code, out, error } = await options.run(command, {
      timeoutMs: longestMs,
      ...(signal && { signal }),
    });
    const text = `${out}\n${error}`;
    // They also mention what they couldn't read or write when they end well.
    const isFine =
      code === 0 &&
      !error.trim() &&
      !/error|fail|corrupted|invalid/i.test(text);
    if (!isFine) {
      const start = text.trim().slice(0, 1000);
      console.error(`${command[0]} found this on ${device} (${code}):${start}`);
    }
    return { isFine, out, text };
  };
  try {
    const sizes = await sizesOf(device);
    if (!sizes) return "errors";
    if (spareBytesOf(folder) < 2 * sizes.records + 64 * 1024 ** 2)
      return "no room";
    const copied = await call("exfat2img", "--output", copy, device);
    if (/failed to write/.test(copied.text)) return "no room";
    if (!copied.isFine) return "errors";
    // The program makes it too short for a disk of more than 2 TB. What is added takes no space.
    await truncate(copy, sizes.disk);
    await removeMark(copy);
    const before = await call("bash", "-c", summing, "bash", copy);
    const repair = await call("fsck.exfat", "--repair-auto", copy);
    const after = await call("bash", "-c", summing, "bash", copy);
    const isSame = /^[\da-f]{64} /.test(before.out) && before.out === after.out;
    const areFine = [before, repair, after].every(({ isFine }) => isFine);
    if (areFine && isSame && /: clean\. /.test(repair.out)) return "good";
    if (!isSame) console.error(`A repair would change ${device}.`);
    return "errors";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return "no programs";
  } finally {
    rmSync(copy, { force: true });
  }
}

/** Of all, and of the lists of its space, where its folders come on top. Undefined when it says nonsense. */
async function sizesOf(
  device: string,
): Promise<{ disk: number; records: number } | undefined> {
  const start = Buffer.alloc(512);
  const file = await open(device, "r");
  try {
    await file.read(start, 0, start.length, 0);
  } finally {
    await file.close();
  }
  const [sectorShift = 0] = start.subarray(108);
  if (sectorShift < 9 || sectorShift > 12) return undefined;
  const sectorBytes = 2 ** sectorShift;
  const disk = Number(start.readBigUInt64LE(72)) * sectorBytes;
  // More than any disk has.
  if (disk > 2 ** 52) return undefined;
  const listBytes = start.readUInt32LE(88) * sectorBytes;
  return { disk, records: listBytes + start.readUInt32LE(92) / 8 };
}

/** The note that nobody has closed the disk. A repair takes it away as well, and nothing else may differ. */
async function removeMark(copy: string): Promise<void> {
  const file = await open(copy, "r+");
  try {
    const flags = Buffer.alloc(1);
    await file.read(flags, 0, 1, 106);
    await file.write(Buffer.from([flags[0]! & ~2]), 0, 1, 106);
  } finally {
    await file.close();
  }
}
