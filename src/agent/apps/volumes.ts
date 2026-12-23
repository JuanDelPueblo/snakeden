import { existsSync, lstatSync, statfsSync, statSync } from "node:fs";
import { chown, mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Owner } from "../../config/app-settings.ts";
import type { Run } from "../run.ts";
import { isIn } from "./layout.ts";
import { mountPoints } from "./machine.ts";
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

  /** Makes an empty one for its owner, unless something is there. */
  async create(path: string, owner?: Owner): Promise<void> {
    if (existsSync(path)) return;
    const parent = dirname(path);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    if (isBtrfs(parent)) {
      await this.must(["btrfs", "subvolume", "create", path]);
    } else {
      await mkdir(path);
    }
    if (owner) await chown(path, owner.user, owner.group);
  }

  /** Makes a folder and those above it inside a volume. What is there already stays as it is. */
  async createIn(volume: string, path: string, owner?: Owner): Promise<void> {
    let folder = volume;
    for (const name of path.split("/").filter(Boolean)) {
      folder = join(folder, name);
      const stat = lstatSync(folder, { throwIfNoEntry: false });
      // The app may have put a link there, which could lead anywhere. Root doesn't follow it.
      if (stat && !stat.isDirectory()) return;
      if (stat) continue;
      await mkdir(folder);
      if (owner) await chown(folder, owner.user, owner.group);
    }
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
    await this.sync(next);
    await rename(path, before);
    await rename(next, path);
    await this.sync(path);
    await this.remove(before);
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
    if (stat && !stat.isDirectory()) {
      throw new AppProblem(
        `${path} must be a folder. If it's a link, move what it leads to here.`,
      );
    }
    if (!isSubvolume(path)) return;
    const list = ["btrfs", "subvolume", "list", "-o", path];
    const { code, out, error } = await this.run(list);
    if (code !== 0) throw new Error(`btrfs ended with ${code}: ${error}`);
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
  const mount = mountPoints().find((one) => isIn(path, one));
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
