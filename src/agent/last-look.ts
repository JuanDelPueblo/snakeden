import { join } from "node:path";
import { date, object, optional, type Shape, text } from "./shape.ts";
import { dataFolder, readJson, writeSafely } from "./store.ts";

/** What the last look for updates found out. Neither apt nor bootc remembers it reliably. */
const parseLook = object({
  /** When a look last succeeded. */
  checkedAt: optional(date),
  /** Why the last one failed. */
  problem: optional(text(500)),
  /** Only for a system image: what its source has, unless it's what this machine has too. */
  offered: optional(
    object({ image: text(500), digest: text(200), version: optional(text()) }),
  ),
});
export type Look = ReturnType<typeof parseLook>;

/** In a file, because the service and the process of a job both look. */
export class LastLook {
  private readonly path: string;

  constructor(path = join(dataFolder, "updates.json")) {
    this.path = path;
  }

  read(): Look {
    return readJson(this.path, parseLook as Shape<Look>) ?? {};
  }

  write(look: Look): void {
    try {
      writeSafely(this.path, JSON.stringify(look));
    } catch (error) {
      // On a full disk, what was found still counts for this report.
      console.error("Couldn't write down the last look for updates:", error);
    }
  }
}
