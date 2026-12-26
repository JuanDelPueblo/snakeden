import { mkdirSync, rmSync } from "node:fs";
import { type FileHandle, open, truncate } from "node:fs/promises";
import { join } from "node:path";
import type { Run } from "../run.ts";
import { spareBytesOf } from "./access.ts";

/** Large disks with many files take a while. */
const longestMs = 6 * 3_600_000;
/** Reads a copy in a form without its holes, and answers with one number for all of it. */
const summing = 'set -o pipefail; exfat2img --output - "$1" | sha256sum';
/**
 * What other systems leave on healthy disks. None of it is about the space of a file, and a repair goes on
 * to look at that afterwards.
 */
const harmless = [
  /^ERROR: \/.*: empty, but has no Fat chain at 0x\w+\. Fix \(y\/N\)\? y$/s,
  /^ERROR: '.*' filename has invalid character '.*'\.$/s,
  /^ERROR: \/: unknown entry type 0x(a1|e2) at 0x\w+\. Delete \(y\/N\)\? y$/s,
  /^ERROR: \/.*: Vendor Extension has zero filled GUID at 0x\w+\. Fix \(y\/N\)\? n$/s,
];

export type ExfatCheck = "good" | "errors" | "no room" | "no programs" | "gone";

/**
 * Whether nothing new can land on what is on an exFAT. It has no journal, so after somebody has pulled it
 * out, it can take space for free that has files or folders in it.
 *
 * The checking program says that everything is fine in cases where it isn't, and to repair a disk can empty
 * files. So this copies all that the disk knows about its files, lets the program repair the copy, and
 * compares the copy before and after. Any difference is an error, except for a few oddities that change
 * nothing about where files are. The disk itself is only read.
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
    const answer = await options.run(command, {
      timeoutMs: longestMs,
      ...(signal && { signal }),
      // Otherwise the names of many files can't be shown, which is another error.
      environment: { LC_ALL: "C.UTF-8" },
    });
    const { code, out, error } = answer;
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
    return { ...answer, isFine, text };
  };
  try {
    let sizes;
    try {
      sizes = await sizesOf(device);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "gone";
      throw error;
    }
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
    const spaceBefore = await sumOfSpace(copy, signal);
    const repair = await call("fsck.exfat", "--repair-auto", copy);
    const spaceAfter = await sumOfSpace(copy, signal);
    const after = await call("bash", "-c", summing, "bash", copy);
    if (!before.isFine || !after.isFine || !/: clean\. /.test(repair.out))
      return "errors";
    if (!/^[\da-f]{64} /.test(before.out)) return "errors";
    if (repair.isFine && before.out === after.out) return "good";
    const isSpaceSame = spaceBefore !== undefined && spaceBefore === spaceAfter;
    if (isSpaceSame && isOnlyOdd(repair)) return "good";
    console.error(`A repair would change ${device}.`);
    return "errors";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return "no programs";
  } finally {
    rmSync(copy, { force: true });
  }
}

/** Whether the program only found what is harmless, and dealt with all of it. */
function isOnlyOdd(repair: { code: number; out: string; error: string }) {
  if (![0, 1].includes(repair.code) || repair.error.trim()) return false;
  const errors = repair.out
    .split("\n")
    .filter((line) => /ERROR|fail|invalid size|invalid start/.test(line));
  return (
    errors.length > 0 &&
    errors.every((line) => harmless.some((one) => one.test(line)))
  );
}

/** Of all, and of the lists of its space, where its folders come on top. Undefined when it says nonsense. */
async function sizesOf(
  device: string,
): Promise<{ disk: number; records: number } | undefined> {
  const file = await open(device, "r");
  try {
    const shape = await shapeOf(file);
    if (!shape) return undefined;
    const { disk, filesAt, parts } = shape;
    return { disk, records: filesAt + parts / 8 };
  } finally {
    await file.close();
  }
}

async function shapeOf(file: FileHandle) {
  const start = await readAt(file, 0, 512);
  const sectorShift = start[108]!;
  if (sectorShift < 9 || sectorShift > 12) return undefined;
  const sector = 2 ** sectorShift;
  const shape = {
    disk: Number(start.readBigUInt64LE(72)) * sector,
    tableAt: start.readUInt32LE(80) * sector,
    /** Everything before it says where files are. */
    filesAt: start.readUInt32LE(88) * sector,
    parts: start.readUInt32LE(92),
    top: start.readUInt32LE(96),
    partBytes: sector * 2 ** start[109]!,
  };
  // More than any disk has.
  return shape.disk > 2 ** 52 || shape.partBytes > 2 ** 25 ? undefined : shape;
}

/** One number for all that says which space is whose: the start of the disk with its table, and the list of free space. */
async function sumOfSpace(
  copy: string,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  const file = await open(copy, "r");
  try {
    const shape = await shapeOf(file);
    const list = shape && (await freeListOf(file, shape));
    if (!list) return undefined;
    const hash = new Bun.CryptoHasher("sha256");
    for (const { at, bytes } of [{ at: 0, bytes: shape.filesAt }, list]) {
      const step = 4 * 1024 * 1024;
      for (let done = 0; done < bytes; done += step) {
        signal?.throwIfAborted();
        hash.update(
          await readAt(file, at + done, Math.min(step, bytes - done)),
        );
      }
    }
    return hash.digest("hex");
  } finally {
    await file.close();
  }
}

/** The top folder says where the list of free space is. */
async function freeListOf(
  file: FileHandle,
  shape: NonNullable<Awaited<ReturnType<typeof shapeOf>>>,
): Promise<{ at: number; bytes: number } | undefined> {
  const { filesAt, partBytes, parts, tableAt } = shape;
  let part = shape.top;
  // A folder can have 256 MB.
  for (let read = 0; read < 2 ** 28; read += partBytes) {
    if (part < 2 || part >= parts + 2) return undefined;
    const placeOf = (one: number) => filesAt + (one - 2) * partBytes;
    const records = await readAt(file, placeOf(part), partBytes);
    for (let i = 0; i < records.length; i += 32) {
      if (records[i] === 0) return undefined;
      if (records[i] !== 0x81) continue;
      const at = placeOf(records.readUInt32LE(i + 20));
      return { at, bytes: Math.ceil(parts / 8) };
    }
    part = (await readAt(file, tableAt + 4 * part, 4)).readUInt32LE(0);
  }
  return undefined;
}

/** What is behind the end counts as empty. */
async function readAt(file: FileHandle, at: number, bytes: number) {
  const part = Buffer.alloc(bytes);
  await file.read(part, 0, bytes, at);
  return part;
}

/** The note that nobody has closed the disk. A repair takes it away as well, and nothing else may differ. */
async function removeMark(copy: string): Promise<void> {
  const file = await open(copy, "r+");
  try {
    const [flags = 0] = await readAt(file, 106, 1);
    await file.write(Buffer.from([flags & ~2]), 0, 1, 106);
  } finally {
    await file.close();
  }
}
