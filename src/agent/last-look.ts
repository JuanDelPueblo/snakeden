import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  date,
  flag,
  list,
  object,
  optional,
  type Shape,
  text,
} from "./shape.ts";
import { dataFolder, readJson, writeSafely } from "./store.ts";

/** What the last look for updates found out. bootc doesn't remember it reliably. */
const parseLook = object({
  /** When a look last succeeded. */
  checkedAt: optional(date),
  /** When it was last tried. */
  triedAt: optional(date),
  /** Why the last one failed. */
  problem: optional(text(500)),
  /** It failed because the signature is missing or wrong. */
  isRefused: optional(flag),
  /** What the source of the system has, unless it's what this machine has too. */
  offered: optional(
    object({
      image: text(500),
      digest: text(200),
      version: optional(text()),
      builtAt: optional(date),
      /** As in `Published`. */
      securityAt: optional(date),
      zfs: optional(text(100)),
    }),
  ),
  /** Since when some update has been waiting, however many newer ones came after it. */
  waitingSince: optional(date),
  /** Since when one of them closes a serious security hole. */
  urgentSince: optional(date),
  /** What was downloaded last. bootc forgets it with every restart, but keeps most of what it's made of. */
  downloaded: optional(text(200)),
  /** Why what is offered couldn't be downloaded. */
  downloadProblem: optional(text(500)),
  /** The version that somebody has chosen, and that the machine went back from by itself. */
  failed: optional(object({ digest: text(200), name: text(100) })),
  /** The versions of ZFS in the last versions that have run here. */
  knownZfs: optional(list(object({ digest: text(200), zfs: text(100) }), 10)),
  /** The versions with a date, newest first. */
  versions: optional(list(text(20), 100)),
});
export type Look = ReturnType<typeof parseLook>;

/** The person has gone back to an older version, and wants to stay there. */
const parsePause = object({
  /** Where updates come from when they go on. */
  image: text(500),
  at: date,
  /** The digest of the version that was chosen. Missing when it's the one from before the last update. */
  to: optional(text(200)),
  /** Since when updates were paused before that. */
  before: optional(date),
});
export type Pause = ReturnType<typeof parsePause>;

/** In files, because the service and the process of a job both look. */
export class LastLook {
  constructor(private readonly folder = dataFolder) {}
  private readonly path = () => join(this.folder, "updates.json");
  private readonly pausePath = () => join(this.folder, "updates-paused.json");

  read(): Look {
    return readJson(this.path(), parseLook as Shape<Look>) ?? {};
  }

  write(look: Look): void {
    try {
      writeSafely(this.path(), JSON.stringify(look));
    } catch (error) {
      // On a full disk, what was found still counts for this report.
      console.error("Couldn't write down the last look for updates:", error);
    }
  }

  /** Undefined when updates aren't paused. */
  pause = (): Pause | undefined =>
    readJson(this.pausePath(), parsePause as Shape<Pause | undefined>);

  /** Throws when it can't be written, because the machine would then leave the version again. */
  setPause(pause: Pause | undefined): void {
    if (pause) writeSafely(this.pausePath(), JSON.stringify(pause));
    else rmSync(this.pausePath(), { force: true });
  }
}
