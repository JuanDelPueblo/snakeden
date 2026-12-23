import { existsSync } from "node:fs";
import { bootcUpdater, readHost } from "./bootc.ts";
import { debianUpdater } from "./debian.ts";
import { run as runProgram, type Run } from "./run.ts";
import type { SystemUpdater } from "./system.ts";

/** Linux has this file while a system image runs, whatever bootc says. */
const imageMark = "/run/ostree-booted";
export const isImage = (mark = imageMark) => existsSync(mark);

/** Asks the machine how it's updated. Throws when it can't say, and then it can be asked again. */
export async function chooseUpdater(
  run: Run = runProgram,
  packageList = "/var/lib/dpkg/status",
  mark = imageMark,
): Promise<SystemUpdater> {
  try {
    if ((await readHost(run)).status.booted) return bootcUpdater({ run });
  } catch (error) {
    const isMissing = (error as { code?: unknown }).code === "ENOENT";
    // An image can have a list of packages too, but installing one there would be lost or fail.
    if (isImage(mark) || (!isMissing && !existsSync(packageList))) throw error;
  }
  if (isImage(mark)) throw new Error("bootc doesn't know the image that runs.");
  // A Debian machine can have bootc too, to build images.
  return debianUpdater({ run });
}
