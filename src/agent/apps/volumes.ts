import { existsSync, lstatSync, statfsSync, statSync } from "node:fs";
import { chown, mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Owner } from "../../config/app-settings.ts";
import type { Run } from "../run.ts";
import { isIn } from "./layout.ts";
import { mountPoints, realPathOf } from "./machine.ts";
import { AppProblem } from "./types.ts";

const btrfs = 0x9123683e;
/** The number of the top folder of every subvolume. */
const topOfSubvolume = 256;
const hours = 3_600_000;

/**
 * Folders that can be copied as a whole. On btrfs they are subvolumes, so a copy takes a moment and no
 * space. Elsewhere, each file is copied, which is good enough for development.
 */
export class Volumes {
  private readonly run: Run;

  constructor(run: Run) {
    this.run = run;
  }

  /** Makes an empty one for its owner. False when something is there. */
  async create(path: string, owner?: Owner): Promise<boolean> {
    if (existsSync(path)) return false;
    const parent = dirname(path);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    if (isBtrfs(parent)) {
      await this.must(["btrfs", "subvolume", "create", path]);
    } else {
      await mkdir(path);
    }
    if (owner) await chown(path, owner.user, owner.group);
    return true;
  }

  /**
   * Makes a folder and those above it inside a volume. What is there already stays as it is. Refuses a
   * link on the way: the app may have put it there, and Docker would follow it as root to anywhere.
   * `fill` gets the new folder before it's at its place, so after a kill nobody takes half of it for all.
   */
  async createIn(
    volume: string,
    path: string,
    owner: Owner | undefined,
    fill: (folder: string) => Promise<void>,
  ): Promise<void> {
    let folder = volume;
    const names = path.split("/").filter(Boolean);
    for (const [i, name] of names.entries()) {
      folder = join(folder, name);
      const stat = lstatSync(folder, { throwIfNoEntry: false });
      if (stat?.isDirectory()) continue;
      if (stat?.isFile() && i === names.length - 1) return;
      if (stat) {
        throw new AppProblem(
          `${folder} is a link, or something else that no folder can be mounted from. The app may have been broken into. Look at it, and remove it.`,
        );
      }
      const isLast = i === names.length - 1;
      const next = isLast ? join(dirname(folder), `.${name}.new`) : folder;
      if (isLast) await rm(next, { recursive: true, force: true });
      await mkdir(next);
      if (owner) await chown(next, owner.user, owner.group);
      if (!isLast) continue;
      await fill(next);
      await rename(next, folder);
    }
  }

  /** Gives a new folder and everything in it to somebody. Links themselves, and never what they lead to. */
  async giveTo(path: string, { user, group }: Owner): Promise<void> {
    const command = ["chown", "--recursive", "--no-dereference", "-P"];
    await this.must([...command, `${user}:${group}`, "--", path]);
  }

  /**
   * Turns an ordinary folder on btrfs into a volume with the same content, for example one that somebody
   * has moved here. Nothing may use it meanwhile. After a kill, `repair` comes first.
   */
  async adopt(path: string): Promise<void> {
    if (!existsSync(path) || isSubvolume(path) || !isBtrfs(path)) return;
    const [next, before] = [`${path}.next`, `${path}.before`];
    await this.must(["btrfs", "subvolume", "create", next]);
    // The dot takes the owner and the rights of the folder itself along.
    const command = ["cp", "--archive", "--one-file-system", "--reflink=auto"];
    await this.must([...command, "--", `${path}/.`, `${next}/`]);
    if ((await this.describe(path)) !== (await this.describe(next))) {
      await this.remove(next);
      throw new AppProblem(
        `The data in ${path} can't be copied as it is, so it stays where it is.`,
      );
    }
    await this.sync(next);
    await rename(path, before);
    await rename(next, path);
    await this.sync(path);
    await this.remove(before);
  }

  /** The same for two folders when every file has the same name, kind, rights, owner, size and time. */
  private async describe(path: string): Promise<string> {
    const what = "%P %y %m %U:%G %n %T@ %l";
    const find = `find . -type d -printf '${what}\\0' -o -printf '${what} %s\\0'`;
    const script = `cd "$1" && ${find} | LC_ALL=C sort --zero-terminated | sha256sum`;
    const command = ["sh", "-c", script, "sh", path];
    const { code, out, error } = await this.run(command, { timeoutMs: hours });
    // Each file that can't be read is in the errors, and then the two could be equal by mistake.
    if (code !== 0 || error) throw new Error(`Can't read ${path}: ${error}`);
    return out;
  }

  /** Ends what a kill has left of `adopt`. */
  async repair(path: string): Promise<void> {
    const [next, before] = [`${path}.next`, `${path}.before`];
    if (existsSync(before)) {
      if (existsSync(path)) await this.remove(before);
      else await rename(before, path);
    }
    await this.remove(next);
  }

  /**
   * Copies a volume to a path where nothing is. After a kill, a part of the copy can be there, so the
   * caller has to know when it is complete.
   */
  async copy(
    from: string,
    to: string,
    options: { readOnly?: boolean } = {},
  ): Promise<void> {
    if (isSubvolume(from)) {
      const flags = options.readOnly ? ["-r"] : [];
      await this.must(["btrfs", "subvolume", "snapshot", ...flags, from, to]);
    } else {
      // Not across mount points, because a snapshot doesn't do that either.
      const command = ["cp", "--archive", "--one-file-system"];
      await this.must([...command, "--reflink=auto", "--", from, to]);
    }
  }

  /**
   * Refuses a folder that has something in it that a copy wouldn't have. To go back to such a copy would
   * delete it.
   */
  async requireWhole(path: string): Promise<void> {
    requireNoMounts(path);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isDirectory()) {
      throw new AppProblem(
        `${path} must be a folder. If it's a link, move what it leads to here.`,
      );
    }
    if (!isBtrfs(path)) return;
    // A volume knows those in it. In an ordinary folder, somebody has to look, but only the first time.
    const look = isSubvolume(path)
      ? ["btrfs", "subvolume", "list", "-o", path]
      : [
          ...["find", path, "-xdev", "-mindepth", "1", "-type", "d"],
          ...["-inum", String(topOfSubvolume), "-print", "-quit"],
        ];
    const { code, out, error } = await this.run(look, { timeoutMs: hours });
    if (code !== 0) throw new Error(`${look[0]} ended with ${code}: ${error}`);
    if (out.trim()) {
      throw new AppProblem(
        `There are btrfs subvolumes in ${path}, and a snapshot wouldn't have what is in them. Make them ordinary folders first.`,
      );
    }
  }

  async remove(path: string): Promise<void> {
    requireNoMounts(path);
    if (isSubvolume(path)) {
      const command = ["btrfs", "subvolume", "delete", path];
      const { code } = await this.run(command, { timeoutMs: hours });
      if (code === 0) return;
      // It has other subvolumes in it. Without them, it's removed like a folder.
    }
    await rm(path, { recursive: true, force: true });
  }

  /** Waits until everything that was written is on the disk. */
  async sync(path: string): Promise<void> {
    await this.must(["sync", "--file-system", path]);
  }

  /** Waits until the space of what was removed is free. Btrfs does that in the background. */
  async settle(path: string): Promise<void> {
    if (!isBtrfs(path)) return;
    const command = ["btrfs", "subvolume", "sync", path];
    await this.run(command, { timeoutMs: hours / 6 });
    await this.sync(path);
  }

  /** How much space a folder takes, or undefined when that is too much work. */
  async measure(path: string): Promise<number | undefined> {
    const command = ["nice", "-n", "19", "du", "--summarize"];
    try {
      const { out } = await this.run(
        [...command, "--one-file-system", "--block-size=1", "--", path],
        { timeoutMs: hours / 6 },
      );
      // Files can go away while it counts, so its exit code says little.
      const bytes = Number.parseInt(out, 10);
      return Number.isNaN(bytes) ? undefined : bytes;
    } catch {
      return undefined;
    }
  }

  private async must(command: string[]): Promise<void> {
    const { code, error } = await this.run(command, { timeoutMs: 6 * hours });
    if (code === 0) return;
    if (/no space left/i.test(error)) {
      throw new AppProblem(
        "The disk of this machine is full. Free some space, and try again.",
      );
    }
    throw new Error(`${command[0]} ended with ${code}: ${error}`);
  }
}

function requireNoMounts(path: string): void {
  const real = realPathOf(path);
  const mount = mountPoints().find((one) => isIn(real, one));
  if (!mount) return;
  throw new AppProblem(
    `Something is mounted at ${mount}, inside the data of this app. Mount it outside of SnakeDen's folder, and use its path in the Compose file.`,
  );
}

const isBtrfs = (path: string) => statfsSync(path).type === btrfs;

function isSubvolume(path: string): boolean {
  const stat = statSync(path, { throwIfNoEntry: false });
  return (
    stat !== undefined &&
    stat.isDirectory() &&
    stat.ino === topOfSubvolume &&
    isBtrfs(path)
  );
}
