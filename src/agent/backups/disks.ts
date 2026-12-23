import { existsSync, readdirSync, realpathSync } from "node:fs";
import { mkdir, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { isMountPoint } from "../apps/machine.ts";
import { Queue } from "../apps/queue.ts";
import type { Run } from "../run.ts";
import { tidyExfat } from "./exfat.ts";
import { TargetProblem } from "./restic.ts";

/** Disks that somebody plugs in for a backup. They are only mounted while something uses them. */
export class Disks {
  private readonly run: Run;
  private readonly places: string;
  private readonly links: string;
  private readonly users = new Map<string, number>();
  /** So that nobody unmounts what somebody else has just mounted. */
  private readonly queue = new Queue();

  constructor(options: {
    run: Run;
    /** Where they get mounted, each in a folder of its own. */
    places: string;
    /** Where Linux has a link to each file system, by its UUID. */
    links?: string;
  }) {
    this.run = options.run;
    this.places = options.places;
    this.links = options.links ?? "/dev/disk/by-uuid";
  }

  isThere(uuid: string): boolean {
    return this.linkOf(uuid) !== undefined;
  }

  /** Mounts it, unless it is already. `close` has to be called afterwards, however it went. */
  async open(
    uuid: string,
    name: string,
    /** Where the backups are on it. */
    ownFolder: string,
  ): Promise<{ folder: string; close: () => Promise<void> }> {
    const folder = join(this.places, uuid.toLowerCase());
    await this.queue.run(async () => {
      const users = this.users.get(uuid) ?? 0;
      if (users === 0) {
        await this.mount(uuid, folder, { name, ownFolder });
      }
      this.users.set(uuid, users + 1);
    });
    let isOpen = true;
    const close = async () => {
      if (!isOpen) return;
      isOpen = false;
      await this.queue.run(async () => {
        const users = (this.users.get(uuid) ?? 1) - 1;
        this.users.set(uuid, users);
        if (users === 0) await this.unmount(folder, name);
      });
    };
    return { folder, close };
  }

  /** Lets go of everything that an interruption has left. */
  async clear(): Promise<void> {
    if (!existsSync(this.places)) return;
    for (const name of readdirSync(this.places)) {
      await this.letGo(join(this.places, name));
    }
  }

  private async mount(
    uuid: string,
    folder: string,
    { name, ownFolder }: { name: string; ownFolder: string },
  ) {
    const link = this.linkOf(uuid);
    if (!link) {
      throw new TargetProblem(
        "unreachable",
        `The disk "${name}" isn't plugged in.`,
      );
    }
    // It may still be there from before it was pulled out.
    await this.letGo(folder);
    const device = realpathSync(link);
    await tidyExfat(device, { run: this.run, name, ownFolder });
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const options = ["-o", "nosuid,nodev,noexec,noatime"];
    const { code, error } = await this.run(
      ["mount", ...options, device, folder],
      { timeoutMs: 10 * 60_000 },
    );
    if (code === 0) return;
    await rmdir(folder).catch(() => {});
    throw new TargetProblem(
      "other",
      /unknown filesystem/i.test(error)
        ? `This machine can't use the file system on the disk "${name}". It needs exFAT, ext4 or XFS. Use another disk, or add a partition with one of these to this one. What is on it can stay then.`
        : `The disk "${name}" can't be opened. It may be damaged. Linux says: ${error.trim().split("\n")[0]}`,
    );
  }

  private async unmount(folder: string, name: string): Promise<void> {
    // Only then is everything really on the disk.
    const { code } = await this.run(["umount", folder], {
      timeoutMs: 60 * 60_000,
    });
    if (code === 0) {
      await rmdir(folder).catch(() => {});
      return;
    }
    await this.letGo(folder);
    throw new TargetProblem(
      "other",
      `The disk "${name}" couldn't be closed properly, so the last backup on it may be incomplete. Leave it plugged in, and start the backup again.`,
    );
  }

  /** Also works when the disk is gone. */
  private async letGo(folder: string): Promise<void> {
    while (isMountPoint(folder)) {
      const { code, error } = await this.run(["umount", "--lazy", folder]);
      if (code !== 0) throw new Error(`Couldn't unmount ${folder}: ${error}`);
    }
    await rmdir(folder).catch(() => {});
  }

  private linkOf(uuid: string): string | undefined {
    // Those of Windows are in capital letters.
    return [uuid, uuid.toLowerCase(), uuid.toUpperCase()]
      .map((one) => join(this.links, one))
      .find((link) => existsSync(link));
  }
}
