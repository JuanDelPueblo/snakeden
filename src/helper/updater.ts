import { existsSync } from "node:fs";
import { bootcUpdater, readHost } from "./bootc.ts";
import { debianUpdater } from "./debian.ts";
import { run as runProgram, type Run } from "./run.ts";
import type { SystemUpdater } from "./system.ts";

/** Asks the machine how it's updated. Throws when it can't say, and then it can be asked again. */
export async function chooseUpdater(
  run: Run = runProgram,
  packageList = "/var/lib/dpkg/status",
): Promise<SystemUpdater> {
  try {
    if ((await readHost(run)).status.booted) return bootcUpdater({ run });
  } catch (error) {
    const isMissing = (error as { code?: unknown }).code === "ENOENT";
    if (!isMissing && !existsSync(packageList)) throw error;
  }
  // A Debian machine can have bootc too, to build images.
  return debianUpdater({ run });
}
