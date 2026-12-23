import {
  closeSync,
  constants,
  lstatSync,
  openSync,
  readlinkSync,
} from "node:fs";
import { join } from "node:path";

/** An open folder. Its path here leads to it, wherever it's moved in the meantime. */
export type OpenFolder = { path: string; close: () => void };

/**
 * Opens the folder at a path below another one, or the last one on the way that is there. Whatever writes
 * to these folders can put a link in the place of one, which would lead root anywhere, so this follows none.
 */
export function openInside(
  top: string,
  path: string,
): OpenFolder & { inside: string } {
  const flags = constants.O_RDONLY | constants.O_DIRECTORY;
  let folder = openSync(top, flags);
  const inside: string[] = [];
  for (const name of path.split("/")) {
    if (!name || name === ".") continue;
    if (name === "..") break;
    try {
      const next = openSync(
        join(pathOf(folder), name),
        flags | constants.O_NOFOLLOW,
      );
      closeSync(folder);
      folder = next;
      inside.push(name);
    } catch {
      break;
    }
  }
  return {
    path: pathOf(folder),
    inside: inside.join("/"),
    close: () => closeSync(folder),
  };
}

/** Other programs can use it too, as long as this one runs. */
const pathOf = (file: number) => `/proc/${process.pid}/fd/${file}`;

/** Where an open folder is now. */
export const realPathOf = ({ path }: OpenFolder) => readlinkSync(path);

/** Such as "photo.jpg.restored-2026-01-31", with a number when that is there already. */
export function freeNameIn(folder: string, name: string, now: Date): string {
  const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map((part) => String(part).padStart(2, "0"))
    .join("-");
  const first = `${shortenName(name)}.restored-${day}`;
  for (let i = 1; ; i++) {
    const free = i === 1 ? first : `${first}-${i}`;
    const there = lstatSync(join(folder, free), { throwIfNoEntry: false });
    if (!there) return free;
  }
}

/** Linux allows 255 bytes. */
function shortenName(name: string): string {
  let short = name;
  while (Buffer.byteLength(short) > 200) short = short.slice(0, -1);
  return short.toWellFormed();
}
