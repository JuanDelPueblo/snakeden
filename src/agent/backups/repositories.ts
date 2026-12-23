import { readdirSync, rmSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import type { BackupTarget } from "../../config/backup.ts";
import type { Run } from "../run.ts";
import { openWay, type Way } from "./access.ts";
import type { Disks } from "./disks.ts";
import { type BackupLayout, shortHash } from "./layout.ts";
import { Restic, TargetProblem } from "./restic.ts";
import type { BackupSecrets } from "./secrets.ts";
import type { BackupState } from "./state.ts";

export type OpenRepository = Pick<Way, "folder" | "close"> & {
  restic: Restic;
};

/** Opens the repositories of the targets, and makes them the first time. */
export class Repositories {
  private readonly options: {
    run: Run;
    machine: string;
    layout: BackupLayout;
    state: BackupState;
    disks: Disks;
    isMounted: (path: string) => boolean;
  };

  constructor(options: Repositories["options"]) {
    this.options = options;
  }

  /** `close` has to be called afterwards, however it went. */
  async open(
    target: BackupTarget,
    secrets: BackupSecrets,
    options: {
      mayCreate?: boolean;
      signal?: AbortSignal;
      onWait?: () => void;
      /** Somebody waits for the answer. */
      isUrgent?: boolean;
    } = {},
  ): Promise<OpenRepository> {
    const { run, machine } = this.options;
    const { mayCreate = false, signal, onWait, isUrgent = false } = options;
    this.forgetOtherPlace(target);
    const way = await openWay(target, secrets, this.options);
    const { access, folder, close } = way;
    try {
      const restic = new Restic({
        ...{ run, access, machine, hostname: hostname() },
        ...(signal && { signal }),
        ...(onWait && { onWait }),
      });
      await this.identify(target, restic, { mayCreate, isUrgent, folder });
      return { restic, close, ...(folder && { folder }) };
    } catch (error) {
      await close();
      throw error;
    }
  }

  /** After somebody has changed its path, what is known about the place before says nothing. */
  private forgetOtherPlace(target: BackupTarget): void {
    const { state } = this.options;
    const { kind, path = "" } = target;
    const uuid = kind === "disk" ? target.uuid : "";
    const place = shortHash(JSON.stringify([kind, path, uuid]));
    const known = state.target(target.name);
    if (known.place === place) return;
    state.updateTarget(target.name, {
      ...{ place, good: [], repository: undefined },
      ...{ goodAt: undefined, damage: undefined, test: undefined },
      isDamagedInside: undefined,
      ...{ checkedAt: undefined, checkedPart: undefined, future: undefined },
      ...{ prunedAt: undefined, bytes: undefined },
    });
  }

  private async identify(
    { name }: BackupTarget,
    restic: Restic,
    {
      mayCreate,
      isUrgent,
      folder,
    }: { mayCreate: boolean; isUrgent: boolean; folder: string | undefined },
  ): Promise<void> {
    const { state } = this.options;
    const { repository: known } = state.target(name);
    let id: string;
    try {
      // Without a connection, restic tries again for a quarter of an hour.
      id = await restic.id(isUrgent ? 90_000 : undefined);
    } catch (error) {
      if (!(error instanceof TargetProblem) || error.kind !== "missing")
        throw error;
      if (known) {
        throw new TargetProblem(
          "missing",
          `The backups that were in "${name}" are gone. Check that it's the right place and that nobody has moved them. To begin anew there, give the target another name in machine.toml.`,
        );
      }
      if (!mayCreate) throw error;
      id = await begin(restic, folder);
    }
    if (known === id) return;
    state.updateTarget(name, {
      repository: id,
      // Somebody has put another one there.
      ...(known && known !== id && { good: [], goodAt: undefined }),
    });
  }
}

/** What is half made can't be used, so nothing of it stays, for example when there isn't enough space. */
async function begin(
  restic: Restic,
  folder: string | undefined,
): Promise<string> {
  const wasEmpty = folder !== undefined && readdirSync(folder).length === 0;
  try {
    return await restic.init();
  } catch (error) {
    if (wasEmpty) {
      try {
        for (const name of readdirSync(folder)) {
          rmSync(join(folder, name), { recursive: true });
        }
      } catch {
        // The disk is gone, for example.
      }
    }
    throw error;
  }
}

/**
 * Restic writes a file in a folder under another name first, and forgets it there when it's killed. Only
 * while nobody else saves something there. A restore only writes a lock.
 */
export function removeHalfWritten(folder: string): void {
  for (const place of ["data", "index", "snapshots", "keys"]) {
    const files = readdirSync(join(folder, place), {
      ...{ recursive: true, withFileTypes: true },
    });
    for (const { parentPath, name } of files) {
      if (!/^[\da-f]{64}-tmp-\d+$/.test(name)) continue;
      rmSync(join(parentPath, name), { force: true });
    }
  }
}
