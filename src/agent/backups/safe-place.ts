import {
  closeSync,
  constants,
  lstatSync,
  openSync,
  readlinkSync,
} from "node:fs";
import {
  copyFile,
  lchown,
  link,
  lstat,
  lutimes,
  mkdir,
  open,
  readdir,
  readlink,
  symlink,
} from "node:fs/promises";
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

/** A folder that is being copied. Until it's done, only root can go into it. */
type Tree = {
  top: string;
  /** The way from there to what is copied now. */
  inside: Buffer;
  /** The first place of each file that has several names. */
  files: Map<string, Buffer>;
};

/**
 * Copies a file or a folder that only root can reach into an open folder that others can write to. Each
 * step begins at an open folder and makes something new, so a link that somebody puts there in this moment
 * leads nowhere. Names are bytes, because not all of them are text. A file with several names stays one.
 */
export async function copyInto(
  from: string | Buffer,
  folder: Pick<OpenFolder, "path">,
  name: string | Buffer,
  tree?: Tree,
): Promise<void> {
  const to = joined(folder.path, name);
  const stat = await lstat(from);
  const { uid, gid, atime, mtime } = stat;
  if (stat.isSymbolicLink()) {
    await symlink(await readlink(from, { encoding: "buffer" }), to);
    await lchown(to, uid, gid);
    await lutimes(to, atime, mtime);
    return;
  }
  // What else there is, such as a pipe, a program makes by itself.
  if (!stat.isFile() && !stat.isDirectory()) return;
  if (tree && stat.isFile() && stat.nlink > 1) {
    const number = `${stat.dev}:${stat.ino}`;
    const first = tree.files.get(number);
    if (first) {
      const isLinked = await link(joined(tree.top, first), to).then(
        () => true,
        // A file can only have so many names.
        () => false,
      );
      if (isLinked) return;
    }
    tree.files.set(number, tree.inside);
  }
  if (stat.isFile()) {
    // On btrfs, this takes no space.
    const { COPYFILE_EXCL, COPYFILE_FICLONE } = constants;
    await copyFile(from, to, COPYFILE_EXCL | COPYFILE_FICLONE);
  } else {
    await mkdir(to, { mode: 0o700 });
  }
  const files: Tree["files"] = new Map();
  const kind = stat.isFile() ? constants.O_NONBLOCK : constants.O_DIRECTORY;
  const made = await open(to, constants.O_RDONLY | constants.O_NOFOLLOW | kind);
  try {
    if (stat.isDirectory()) {
      const path = pathOf(made.fd);
      for (const one of await readdir(from, { encoding: "buffer" })) {
        await copyInto(joined(from, one), { path }, one, {
          ...{ top: tree?.top ?? path, files: tree?.files ?? files },
          inside: tree ? joined(tree.inside, one) : one,
        });
      }
    }
    await made.chown(uid, gid);
    await made.chmod(stat.mode & 0o7777);
    await made.utimes(atime, mtime);
  } finally {
    await made.close();
  }
}

const joined = (folder: string | Buffer, name: string | Buffer) =>
  Buffer.concat([Buffer.from(folder), Buffer.from("/"), Buffer.from(name)]);
