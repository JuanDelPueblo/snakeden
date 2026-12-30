import { isName } from "../config/files.ts";
import {
  date,
  exactly,
  flag,
  list,
  number,
  object,
  oneOf,
  optional,
  type Shape,
  ShapeError,
  text,
  whole,
} from "./shape.ts";

// What travels about backups. The words are those of backups/types.ts.

const words = text(1000);
const bytes = number(0);
/** As machine.toml calls it. The agent takes only those that are there. */
export const targetName = text(40, /^[\p{L}\d][\p{L}\d ._-]*$/u);
/** The name that restic gives a backup. */
export const backupId = text(64, /^[0-9a-f]{6,64}$/);
/** A ZFS dataset or volume, such as "vault/vms" or "tank/vms/dev". */
export const datasetName: Shape<string> = (value) => {
  const name = text(300, /^[a-z][\w.-]*(\/[\w.-]+)+$/i)(value);
  if (name.split("/").some((part) => part === "." || part === "..")) {
    throw new ShapeError("Expected a ZFS dataset.");
  }
  return name;
};
/** The snapshot that `VmCopies` makes. */
export const vmCopySnapshot = text(40, /^snakeden-copy-\d{8}T\d{6}Z$/);
/** The numeric GUID that ZFS gives a snapshot. */
export const vmCopyGuid = text(20, /^\d{1,20}$/);

type Item =
  | { kind: "app"; app: string }
  | { kind: "folder"; path: string }
  | { kind: "machine" };
export const item: Shape<Item> = (value) => {
  const kind = oneOf(
    "app",
    "folder",
    "machine",
  )((value as { kind?: unknown } | null)?.kind);
  if (kind === "machine") return { kind };
  if (kind === "folder")
    return { kind, ...object({ path: text(1000) })(value) };
  const { app } = object({ app: text(40) })(value);
  if (!isName(app)) throw new ShapeError("Expected the name of an app.");
  return { kind, app };
};

/** A path inside of a backup, or nothing for its top. It never leads out of it. */
export const inside: Shape<string> = (value) => {
  const path = exactly(4096)(value);
  const isPlain = path
    .split("/")
    .every((part) => part !== "" && part !== "." && part !== "..");
  if (path !== "" && !isPlain) {
    throw new ShapeError("Expected a path inside of a backup.");
  }
  return path;
};

const busy = optional(object({ step: text(300), startedAt: date }));

const target = object({
  name: targetName,
  kind: oneOf("rclone", "rest", "folder", "disk"),
  busy,
  goodAt: optional(date),
  last: optional(
    object({
      endedAt: date,
      succeeded: flag,
      interrupted: optional(flag),
      message: optional(words),
    }),
  ),
  nextAt: optional(date),
  disk: optional(
    object({ isThere: flag, seenAt: optional(date), mayBeRemoved: flag }),
  ),
  bytes: optional(bytes),
  freeBytes: optional(bytes),
  checkedAt: optional(date),
  test: optional(object({ at: date, succeeded: flag, message: words })),
  alerts: list(
    object({
      kind: oneOf("late", "failed", "damaged", "test", "away", "clock"),
      text: words,
      backups: optional(list(backupId, 200)),
    }),
    10,
  ),
});

export const backupsState = object({
  /** The clock of the machine, as in a report. */
  now: date,
  /** Why there are fewer than machine.toml asks for. */
  problem: optional(words),
  /** Git has a password for the backups of this machine. */
  hasPassword: flag,
  targets: list(target, 20),
  items: list(
    object({
      item,
      name: text(300),
      backups: list(
        object({
          target: targetName,
          at: optional(date),
          bytes: optional(bytes),
          /** Missing while nothing runs there, and from agents that don't tell it. */
          run: optional(
            object({
              state: oneOf("waiting", "uploading", "uploaded", "failed"),
              percent: optional(whole(0, 100)),
            }),
          ),
        }),
        20,
      ),
      isLeftOut: optional(flag),
      problem: optional(words),
      note: optional(words),
    }),
    500,
  ),
  vms: list(
    object({
      name: text(40),
      busy,
      goodAt: optional(date),
      nextAt: optional(date),
      problem: optional(words),
    }),
    100,
  ),
  /** File systems that somebody has plugged in and that nothing uses. */
  disks: list(
    object({
      uuid: text(64, /^[\da-f]{4,}(-[\da-f]{4,})*$/i),
      name: text(200),
      sizeBytes: whole(),
    }),
    20,
  ),
});
export type BackupsState = ReturnType<typeof backupsState>;

/** Longer lists are cut, and the newest stay. */
export const mostListed = 1000;
export const mostEntries = 3000;
export const mostVmCopies = 1000;

export const listedBackups = object({
  targets: list(
    object({
      target: targetName,
      problem: optional(words),
      backups: list(
        object({
          id: backupId,
          at: date,
          bytes: optional(bytes),
          files: optional(whole()),
          isIncomplete: optional(flag),
          isFromFuture: optional(flag),
        }),
        mostListed,
      ),
    }),
    20,
  ),
});
export type ListedBackups = ReturnType<typeof listedBackups>;

export const listedVmCopies = object({
  disk: datasetName,
  to: datasetName,
  copies: list(
    object({
      name: vmCopySnapshot,
      guid: vmCopyGuid,
      at: date,
    }),
    mostVmCopies,
  ),
});
export type ListedVmCopies = ReturnType<typeof listedVmCopies>;

export const backupEntries = object({
  entries: list(
    object({
      /** Taken exactly, because somebody may want to restore this very file. */
      name: exactly(1000),
      kind: oneOf("file", "folder", "other"),
      bytes: optional(bytes),
      changedAt: optional(date),
    }),
    mostEntries,
  ),
  /** There are more than fit. */
  isCut: optional(flag),
});
export type BackupEntries = ReturnType<typeof backupEntries>;
