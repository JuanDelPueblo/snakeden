import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { mkdir, rmdir } from "node:fs/promises";
import { join } from "node:path";
import { isMountPoint } from "../apps/machine.ts";
import { Queue } from "../apps/queue.ts";
import type { Run } from "../run.ts";
import { findErrors, readExfat } from "./exfat.ts";
import { stoppedProblem, TargetProblem } from "./restic.ts";

type Opening = {
  /** That of the target, for people. */
  name: string;
  /** Without it, a disk with errors can still be read. */
  mayWrite: boolean;
  signal?: AbortSignal;
  /** Called when the disk has to be checked first. */
  onCheck?: () => void;
};
type OpenDisk = {
  folder: string;
  isReadOnly: boolean;
  /** When it was plugged in. */
  since?: number;
};
type Health = "good" | "errors" | "unknown";

/** Disks that somebody plugs in for a backup. They are only mounted while something uses them. */
export class Disks {
  private readonly run: Run;
  private readonly places: string;
  private readonly notes: string;
  private readonly links: string;
  private readonly users = new Map<string, OpenDisk & { count: number }>();
  /** So that nobody unmounts what somebody else has just mounted. A check of one disk stops no other. */
  private readonly queues = new Map<string, Queue>();
  /** What a check has found since a disk was plugged in. */
  private readonly known = new Map<string, { since: number; health: Health }>();

  constructor(options: {
    run: Run;
    /** Where they get mounted, each in a folder of its own. */
    places: string;
    /** Has a file for each disk that isn't closed. It outlives a restart. */
    notes: string;
    /** Where Linux has a link to each file system, by its UUID. */
    links?: string;
  }) {
    this.run = options.run;
    this.places = options.places;
    this.notes = options.notes;
    this.links = options.links ?? "/dev/disk/by-uuid";
  }

  isThere(uuid: string): boolean {
    return this.linkOf(uuid) !== undefined;
  }

  /** Mounts it, unless it is already. `close` has to be called afterwards, however it went. */
  async open(
    uuid: string,
    opening: Opening,
  ): Promise<OpenDisk & { close: () => Promise<void> }> {
    const id = uuid.toLowerCase();
    const queue = this.queues.get(id) ?? new Queue();
    this.queues.set(id, queue);
    const disk = await queue.run(async () => {
      const known = this.users.get(id);
      if (known?.isReadOnly && opening.mayWrite) throw errorsOn(opening.name);
      const disk = known ?? {
        ...(await this.mount(uuid, opening)),
        count: 0,
      };
      disk.count++;
      this.users.set(id, disk);
      return disk;
    });
    let isOpen = true;
    const close = async () => {
      if (!isOpen) return;
      isOpen = false;
      await queue.run(async () => {
        if (--disk.count > 0) return;
        this.users.delete(id);
        await this.unmount(uuid, disk, opening.name);
      });
    };
    const { folder, isReadOnly } = disk;
    return { folder, isReadOnly, close };
  }

  /** Lets go of everything that an interruption has left. */
  async clear(): Promise<void> {
    if (!existsSync(this.places)) return;
    for (const name of readdirSync(this.places)) {
      await this.letGo(join(this.places, name));
    }
  }

  private async mount(uuid: string, opening: Opening): Promise<OpenDisk> {
    const { name, mayWrite } = opening;
    const link = this.linkOf(uuid);
    if (!link) {
      throw new TargetProblem(
        "unreachable",
        `The disk "${name}" isn't plugged in.`,
      );
    }
    const folder = join(this.places, uuid.toLowerCase());
    // It may still be there from before it was pulled out.
    await this.letGo(folder);
    const device = realpathSync(link);
    const exfat = await readExfat(device);
    const health = exfat
      ? await this.look(uuid, device, exfat.isLeftOpen, opening)
      : "good";
    if (mayWrite && health === "errors") throw errorsOn(name);
    if (mayWrite && health === "unknown") {
      throw new TargetProblem(
        "other",
        `The disk "${name}" was unplugged too early, and can't be checked here. Update the system of this machine, then start the backup again.`,
      );
    }
    const isReadOnly = health !== "good";
    // Whatever happens from here on, the next one has to look at the disk first.
    if (!isReadOnly) this.note(uuid);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const options = [
      ...["nosuid", "nodev", "noexec", "noatime"],
      ...(isReadOnly ? ["ro"] : []),
      // Without it, the driver for exFAT leaves new names half written for a while. Each of eight disks
      // that were pulled out in the middle of a backup had errors then, and with it none of them.
      ...(exfat ? ["dirsync"] : []),
    ];
    const { code, error } = await this.run(
      ["mount", "-o", options.join(","), device, folder],
      { timeoutMs: 10 * 60_000 },
    );
    if (code === 0) {
      const since = this.pluggedInAt(uuid);
      return { folder, isReadOnly, ...(since !== undefined && { since }) };
    }
    await rmdir(folder).catch(() => {});
    throw new TargetProblem(
      "other",
      /unknown filesystem/i.test(error)
        ? `The disk "${name}" has a file system that this machine can't use. Use a disk with exFAT, ext4 or XFS, or add a partition with one of these to this disk. Its other files can stay.`
        : `The disk "${name}" can't be opened. It may be damaged. Linux says: ${error.trim().split("\n")[0]}`,
    );
  }

  /** Only a disk that somebody has pulled out needs a check. A large one takes minutes. */
  private async look(
    uuid: string,
    device: string,
    isLeftOpen: boolean,
    { mayWrite, signal, onCheck }: Opening,
  ): Promise<Health> {
    // Another computer can have taken the note on the disk away.
    if (!isLeftOpen && !existsSync(this.noteOf(uuid))) return "good";
    const since = this.pluggedInAt(uuid);
    const known = this.known.get(uuid);
    // Somebody may have repaired it in the meantime.
    const isStill = known?.health === "good" || !mayWrite;
    if (known && known.since === since && isStill) return known.health;
    onCheck?.();
    let found;
    try {
      found = await findErrors(device, {
        ...{ run: this.run, ...(signal && { signal }) },
      });
    } catch (error) {
      if (signal?.aborted) throw stoppedProblem();
      throw error;
    }
    const health = found === "none" ? "good" : found;
    if (since !== undefined) this.known.set(uuid, { since, health });
    return health;
  }

  private async unmount(
    uuid: string,
    { folder, isReadOnly, since }: OpenDisk,
    name: string,
  ): Promise<void> {
    // Only then is everything really on the disk.
    const { code } = await this.run(["umount", folder], {
      timeoutMs: 60 * 60_000,
    });
    if (code === 0) {
      await rmdir(folder).catch(() => {});
      // It also works when the disk is gone, and then not everything is on it.
      const isSame = since !== undefined && since === this.pluggedInAt(uuid);
      if (isSame && !isReadOnly) rmSync(this.noteOf(uuid), { force: true });
      return;
    }
    this.known.delete(uuid);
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

  private noteOf = (uuid: string) => join(this.notes, uuid.toLowerCase());

  private note(uuid: string): void {
    mkdirSync(this.notes, { recursive: true, mode: 0o700 });
    writeFileSync(this.noteOf(uuid), "");
  }

  /** Linux makes the link anew each time. */
  private pluggedInAt(uuid: string): number | undefined {
    const link = this.linkOf(uuid);
    if (!link) return undefined;
    return lstatSync(link, { throwIfNoEntry: false })?.ctimeMs;
  }

  private linkOf(uuid: string): string | undefined {
    // Those of Windows are in capital letters.
    return [uuid, uuid.toLowerCase(), uuid.toUpperCase()]
      .map((one) => join(this.links, one))
      .find((link) => existsSync(link));
  }
}

const errorsOn = (name: string) =>
  new TargetProblem(
    "other",
    `The disk "${name}" has errors. Repair it on a Windows PC or Mac, then start the backup again.`,
  );
