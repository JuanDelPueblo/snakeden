import { createHash } from "node:crypto";
import { join } from "node:path";
import type { Item } from "./types.ts";

/** Where everything of the backups is, below the folder of the agent. */
export const backupLayoutOf = (root: string) => {
  const top = join(root, "backup");
  return {
    root,
    top,
    state: join(top, "state.json"),
    /** What restic has read before. It can be deleted at any time. */
    cache: join(top, "cache"),
    /** For files that are being put together. /tmp can be in the memory of the machine. */
    temporary: join(top, "tmp"),
    /** What is being read, as it was at one moment. */
    frozen: join(top, "frozen"),
    /** What is being restored. It's on the same disk as the data of the apps. */
    restored: join(top, "restored"),
    /** Has a file for each disk that is written to, until it's closed. */
    disks: join(top, "disks"),
    /** Of each remote, and what names the text in Git that it began with. */
    rclone: (remote: string) => ({
      config: join(top, "rclone", `${shortHash(remote)}.conf`),
      start: join(top, "rclone", `${shortHash(remote)}.start`),
    }),
  };
};
export type BackupLayout = ReturnType<typeof backupLayoutOf>;

/** In each backup: the data itself, and what SnakeDen knows about it. */
export const dataFolder = "data";
export const manifestFile = "snakeden.json";

/** The tag of an item in restic, which separates tags with commas. */
export function tagOf(item: Item): string {
  if (item.kind === "app") return `app:${item.app}`;
  if (item.kind === "machine") return "machine";
  return `folder:${item.path.replace(/[%,]/g, encodeURIComponent)}`;
}

export function itemOf(tag: string): Item | undefined {
  if (tag === "machine") return { kind: "machine" };
  const [, kind, name = ""] = /^(app|folder):(.+)$/s.exec(tag) ?? [];
  if (kind === "app") return { kind, app: name };
  if (kind !== "folder") return undefined;
  const path = name.replace(/%25|%2C/g, decodeURIComponent);
  return { kind, path };
}

export const isSame = (a: Item, b: Item) => tagOf(a) === tagOf(b);

export const shortHash = (text: string) =>
  createHash("sha256").update(text).digest("hex").slice(0, 12);

/** The name of an item as a folder. It's always the same one, so restic finds what it knows about it. */
export function folderNameOf(item: Item): string {
  if (item.kind === "app") return `app-${item.app}`;
  if (item.kind === "machine") return "machine";
  return `folder-${shortHash(item.path)}`;
}

export function nameOf(item: Item): string {
  if (item.kind === "app") return item.app;
  return item.kind === "folder" ? item.path : "This machine";
}
