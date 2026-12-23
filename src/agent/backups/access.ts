import { existsSync, mkdirSync, readFileSync, statfsSync } from "node:fs";
import { join } from "node:path";
import type { BackupTarget } from "../../config/backup.ts";
import type { Disks } from "./disks.ts";
import type { BackupLayout } from "./layout.ts";
import { type Access, fullWords, TargetProblem } from "./restic.ts";
import {
  type BackupSecrets,
  hider,
  placeRcloneConfig,
  readRemote,
} from "./secrets.ts";

/** An open way to a target. */
export type Way = {
  access: Access;
  /** The folder on this machine, when it's one. */
  folder?: string;
  /** Has to be called afterwards, however it went. */
  close: () => Promise<void>;
};

/** What somebody wants there. */
export type Purpose = {
  /** Then a disk is opened in a way that nobody can write to it. */
  onlyReads?: boolean;
  signal?: AbortSignal;
  /** Called when a disk has to be checked first. */
  onCheck?: () => void;
  /** Called when something else has to end first. */
  onWait?: () => void;
};

/** Google allows about this many requests per second before it slows a program down. */
const requestsPerSecond = "10";

/** Opens the way to a target: checks that its pool is there, mounts its disk, or prepares rclone. */
export async function openWay(
  target: BackupTarget,
  secrets: BackupSecrets,
  options: {
    layout: BackupLayout;
    machine: string;
    disks: Disks;
    isMounted: (path: string) => boolean;
  } & Purpose,
): Promise<Way> {
  const { layout, machine, disks, isMounted } = options;
  mkdirSync(layout.temporary, { recursive: true, mode: 0o700 });
  const [remote = ""] = target.kind === "rclone" ? target.path.split(":") : [];
  const { config: known } = layout.rclone(remote);
  const configs = [
    secrets.rclone ?? "",
    // What rclone has got since then is as secret.
    existsSync(known) ? readFileSync(known, "utf8") : "",
  ];
  const { name, uploadLimit } = target;
  const access = {
    ...{ name, isRemote: false, hide: hider(secrets, configs) },
    ...(uploadLimit && { uploadLimit }),
    environment: {
      RESTIC_PASSWORD: secrets.password,
      RESTIC_CACHE_DIR: layout.cache,
      TMPDIR: layout.temporary,
      // Some systems start services without one.
      HOME: layout.top,
    },
  };
  const close = async () => {};

  if (target.kind === "folder") {
    // Without its pool, everything would land on the disk of the system.
    const pool = poolOf(target.path);
    if (!isMounted(pool)) {
      throw new TargetProblem(
        "unreachable",
        `${pool} isn't there, so "${name}" can't be reached. Check the pool ${pool.slice("/mnt/".length)}.`,
      );
    }
    mkdirSync(target.path, { recursive: true, mode: 0o700 });
    const { path: folder } = target;
    return { access: { ...access, repository: folder }, folder, close };
  }

  if (target.kind === "disk") {
    const { onlyReads = false, signal, onCheck, onWait } = options;
    const disk = await disks.open(target.uuid, {
      ...{ name, mayWrite: !onlyReads },
      ...(signal && { signal }),
      ...(onCheck && { onCheck }),
      ...(onWait && { onWait }),
    });
    // Another machine can use the same disk.
    const folder = join(disk.folder, target.path ?? `snakeden/${machine}`);
    const { isReadOnly } = disk;
    try {
      if (!isReadOnly) mkdirSync(folder, { recursive: true, mode: 0o700 });
    } catch (error) {
      await disk.close();
      const { code, message } = error as NodeJS.ErrnoException;
      throw code === "ENOSPC"
        ? new TargetProblem("full", fullWords(name))
        : new TargetProblem(
            "other",
            `Nothing can be written to the disk "${name}". Linux says: ${message}`,
          );
    }
    const { close } = disk;
    const own = { ...access, repository: folder, isReadOnly };
    return { access: own, folder, close };
  }

  if (target.kind === "rest") {
    const environment = {
      ...access.environment,
      ...(secrets.rest && {
        RESTIC_REST_USERNAME: secrets.rest.user,
        RESTIC_REST_PASSWORD: secrets.rest.password,
      }),
    };
    const repository = `rest:${target.path}`;
    return {
      access: { ...access, repository, environment, isRemote: true },
      close,
    };
  }

  if (secrets.rclone === undefined) {
    throw new TargetProblem(
      "sign-in",
      `"${name}" needs the file backup/rclone.conf next to machine.toml. Sign in with rclone, and save it there.`,
    );
  }
  const { type, text } = readRemote(secrets.rclone, remote);
  const config = placeRcloneConfig(remote, text, layout);
  const environment = {
    ...access.environment,
    RCLONE_CONFIG: config,
    ...(type === "drive" && {
      RCLONE_TPSLIMIT: requestsPerSecond,
      // Otherwise nothing that is deleted there would give any space back for a month.
      RCLONE_DRIVE_USE_TRASH: "false",
    }),
  };
  const repository = `rclone:${target.path}`;
  return {
    access: { ...access, repository, environment, isRemote: true },
    close,
  };
}

/** Where the pool of a folder below /mnt is mounted. */
export const poolOf = (path: string) => path.split("/").slice(0, 3).join("/");

/** How much can still be written to a folder. */
export function freeBytesOf(folder: string): number {
  const { bavail, bsize } = statfsSync(folder);
  return bavail * bsize;
}

/** How much a test may write to a folder, without taking the last space from the machine. */
export function spareBytesOf(folder: string): number {
  const { bavail, blocks, bsize } = statfsSync(folder);
  return bavail * bsize - Math.min(2 * 1024 ** 3, (blocks * bsize) / 10);
}
