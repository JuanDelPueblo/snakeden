import { constants } from "node:fs";
import { open } from "node:fs/promises";
import type { Run } from "../run.ts";
import { TargetProblem } from "./restic.ts";

/** The program that checks and repairs it, for its errors in files. */
const errorIn = /^ERROR: (\/.*?): /;
/** Large disks with many files take a while. */
const longestMs = 6 * 3_600_000;

/**
 * exFAT has no journal. When a disk was pulled out, it can take space for free that has files in it, and
 * the next one to write there destroys them. It keeps a note about that itself, so only then this looks
 * for errors. In the folders of backups, they are from the backup that was interrupted, and nobody
 * needs those files. Everything else on the disk belongs to somebody, who has to decide.
 */
export async function tidyExfat(
  device: string,
  options: { run: Run; name: string; /** On the disk. */ ownFolder: string },
): Promise<void> {
  if (!(await isLeftOpen(device))) return;
  const { run, name, ownFolder } = options;
  const check = async (way: "-n" | "-p") => {
    const { code, out, error } = await run(["fsck.exfat", way, device], {
      timeoutMs: longestMs,
      // Without it, the program can't write names with other than English letters.
      environment: { LC_ALL: "C.UTF-8" },
    }).catch((problem: NodeJS.ErrnoException) => {
      if (problem.code !== "ENOENT") throw problem;
      return { code: 127, out: "", error: "" };
    });
    const lines = `${out}\n${error}`.split("\n").map((line) => line.trim());
    return { code, errors: lines.filter((line) => /^ERROR|failed/.test(line)) };
  };
  const { code, errors } = await check("-n");
  // Not every machine has the program. Linux itself uses the disk as it is.
  if (code === 127) return;
  const isOwn = (line: string) => {
    const [, path = ""] = errorIn.exec(line) ?? [];
    // Other machines can have theirs next to it.
    return ["snakeden", ownFolder].some((one) =>
      `${path}/`.startsWith(`/${one}/`),
    );
  };
  const foreign = errors.find((line) => !isOwn(line));
  if (foreign !== undefined) {
    const [, path] = errorIn.exec(foreign) ?? [];
    throw new TargetProblem(
      "other",
      `The disk "${name}" was unplugged too early, and has errors outside of the backups${path ? `, for example in ${path.slice(1)}` : ""}. Repair it on a computer with Windows or macOS, then plug it in here again.`,
    );
  }
  if (code === 0 || (code === 4 && errors.length > 0)) {
    // This also counts the free space anew, and takes the note away.
    const repaired = await check("-p");
    if (repaired.code === 0 || repaired.code === 1) return;
    errors.push(...repaired.errors);
  }
  throw new TargetProblem(
    "other",
    `The disk "${name}" was unplugged too early, and can't be repaired here. Check it on a computer with Windows or macOS.${errors[0] ? ` The check says: ${errors.at(-1)}` : ""}`,
  );
}

/** Whether it's exFAT that nobody has closed. */
async function isLeftOpen(device: string): Promise<boolean> {
  const start = Buffer.alloc(512);
  try {
    // Fails while it's mounted. It has the note then too, and nobody may repair it.
    const file = await open(device, constants.O_RDONLY | constants.O_EXCL);
    try {
      await file.read(start, 0, start.length, 0);
    } finally {
      await file.close();
    }
  } catch {
    // When there is something wrong, to mount it fails as well, and says why.
    return false;
  }
  const isExfat = start.toString("latin1", 3, 11) === "EXFAT   ";
  return isExfat && (start.readUInt16LE(106) & 2) !== 0;
}
