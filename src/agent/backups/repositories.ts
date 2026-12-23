import { existsSync, readdirSync, renameSync, rmSync } from "node:fs";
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
      /** Somebody waits for the answer. */
      isUrgent?: boolean;
    } = {},
  ): Promise<OpenRepository> {
    const { run, machine } = this.options;
    const { mayCreate = false, signal, isUrgent = false } = options;
    this.forgetOtherPlace(target);
    const way = await openWay(target, secrets, this.options);
    const { access, folder, close } = way;
    try {
      const restic = new Restic({
        ...{ run, access, machine, hostname: hostname() },
        ...(signal && { signal }),
      });
      await this.identify(target, way, restic, mayCreate, isUrgent);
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
      ...{ place, good: [], repository: undefined, isNew: undefined },
      ...{ goodAt: undefined, damage: undefined, test: undefined },
      isDamagedInside: undefined,
      ...{ checkedAt: undefined, checkedPart: undefined, clock: undefined },
      ...{ prunedAt: undefined, bytes: undefined },
    });
  }

  private async identify(
    { name }: BackupTarget,
    way: Way,
    restic: Restic,
    mayCreate: boolean,
    isUrgent: boolean,
  ): Promise<void> {
    const { state } = this.options;
    const { repository: known, isNew } = state.target(name);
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
      state.updateTarget(name, { isNew: true });
      try {
        id = await restic.init();
      } catch (error) {
        const isOwn =
          isNew && error instanceof TargetProblem && error.kind === "half-made";
        if (!isOwn || !(await this.putAside(way))) throw error;
        id = await restic.init();
      }
    }
    if (known === id && !isNew) return;
    state.updateTarget(name, {
      ...{ repository: id, isNew: undefined },
      // Somebody has put another one there.
      ...(known && known !== id && { good: [], goodAt: undefined }),
    });
  }

  /**
   * A repository that was still being made when something interrupted it has a key, but no config, and
   * restic refuses to go on. Moves the key aside, when really nothing else is there.
   */
  private async putAside({ access, folder }: Way): Promise<boolean> {
    const isEmpty = (paths: string[]) =>
      paths.every((path) => /^(keys|locks)[^/]*\//.test(path));
    const aside = `keys.unfinished-${Date.now()}`;
    if (folder) {
      const files = readdirSync(folder, {
        ...{ recursive: true, withFileTypes: true },
      })
        .filter((one) => !one.isDirectory())
        .map((one) => join(one.parentPath, one.name).slice(folder.length + 1));
      if (!isEmpty(files) || !existsSync(join(folder, "keys"))) return false;
      renameSync(join(folder, "keys"), join(folder, aside));
      return true;
    }
    const [, place] = /^rclone:(.+)$/.exec(access.repository) ?? [];
    if (!place) return false;
    const { run } = this.options;
    const options = { environment: access.environment, timeoutMs: 600_000 };
    const list = ["rclone", "lsf", "--recursive", "--files-only", place];
    const { code, out } = await run(list, options);
    if (code !== 0 || !isEmpty(out.split("\n").filter(Boolean))) return false;
    const move = ["rclone", "moveto", `${place}/keys`, `${place}/${aside}`];
    return (await run(move, options)).code === 0;
  }
}

/**
 * Restic writes a file in a folder under another name first, and forgets it there when it's killed. Only
 * while nobody else uses the repository.
 */
export function removeHalfWritten(folder: string): void {
  for (const place of ["data", "index", "snapshots", "locks", "keys"]) {
    const files = readdirSync(join(folder, place), {
      ...{ recursive: true, withFileTypes: true },
    });
    for (const { parentPath, name } of files) {
      if (!/^[\da-f]{64}-tmp-\d+$/.test(name)) continue;
      rmSync(join(parentPath, name), { force: true });
    }
  }
}
