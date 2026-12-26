import {
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { open, rmdir } from "node:fs/promises";
import { basename, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isMountPoint } from "../apps/machine.ts";
import { Queue } from "../apps/queue.ts";
import { usable } from "../free-disks.ts";
import type { Run } from "../run.ts";
import { checkExfat } from "./exfat.ts";
import { stoppedProblem, TargetProblem } from "./restic.ts";

type Opening = {
  /** That of the target, for people. */
  name: string;
  /** Without it, the disk can have errors. Nothing changes on it, except that ext4 ends what it was doing. */
  mayWrite: boolean;
  signal?: AbortSignal;
  /** Called when the disk has to be checked first. */
  onCheck?: () => void;
  /** Called when something else has to end first. */
  onWait?: () => void;
};
/** `isSure` is false when something went wrong. The next one who writes then has to look at the disk first. */
export type Close = (isSure?: boolean) => Promise<void>;
type OpenDisk = { folder: string; isReadOnly: boolean };
/** The state of a disk, which differs after somebody else has used it. */
type Moment = {
  /** When it was plugged in. */
  since: number;
  /** How often Linux has written to it since then. */
  writes: number;
};

/** Disks that somebody plugs in for a backup. They are only mounted while something uses them. */
export class Disks {
  private readonly run: Run;
  private readonly places: string;
  private readonly temporary: string;
  private readonly links: string;
  private readonly users = new Map<string, OpenDisk & { count: number }>();
  /** So that nobody unmounts what somebody else has just mounted. */
  private readonly queues = new Map<string, Queue>();
  /** What a check has found, for as long as nobody else can have changed the disk. */
  private readonly checked = new Map<string, Moment & { isGood: boolean }>();

  constructor(options: {
    run: Run;
    /** Where they get mounted, each in a folder of its own. */
    places: string;
    /** For what a check needs. */
    temporary: string;
    /** Where Linux has a link to each file system, by its UUID. */
    links?: string;
  }) {
    this.run = options.run;
    this.places = options.places;
    this.temporary = options.temporary;
    this.links = options.links ?? "/dev/disk/by-uuid";
  }

  isThere(uuid: string): boolean {
    return this.linkOf(uuid) !== undefined;
  }

  /** Throws, with a sentence for people, when no backup would be written to it. Nothing changes on it. */
  async tryOut(uuid: string, name: string): Promise<void> {
    await this.requireGood(uuid, { name, mayWrite: true });
  }

  /** Mounts it, unless it is already. `close` has to be called afterwards, however it went. */
  async open(
    uuid: string,
    opening: Opening,
  ): Promise<OpenDisk & { close: Close }> {
    const { mayWrite, signal, onWait } = opening;
    const id = uuid.toLowerCase();
    const queue = this.queues.get(id) ?? new Queue();
    this.queues.set(id, queue);
    const close = (isSure: boolean) =>
      queue.run(async () => {
        if (!isSure) this.checked.delete(id);
        await this.leave(uuid, opening.name);
      });
    for (let changes = 0; changes < 5;) {
      if (signal?.aborted) throw stoppedProblem();
      // It takes long, and meanwhile others can still read the disk.
      if (mayWrite) await this.requireGood(uuid, opening);
      const entering = queue.run(() => this.enter(uuid, opening));
      let disk;
      try {
        disk = await untilStopped(entering, signal);
      } catch (error) {
        if (signal?.aborted) {
          void entering
            .then((one) => (typeof one === "string" ? undefined : close(true)))
            .catch(() => {});
        }
        throw error;
      }
      if (typeof disk !== "string") {
        let isOpen = true;
        const { folder, isReadOnly } = disk;
        return {
          ...{ folder, isReadOnly },
          async close(isSure = true) {
            if (!isOpen) return;
            isOpen = false;
            await close(isSure);
          },
        };
      }
      if (disk === "changed") {
        changes++;
        continue;
      }
      onWait?.();
      await sleep(1_000, undefined, signal && { signal }).catch(() => {});
    }
    throw mountedElsewhere(opening.name);
  }

  /** Lets go of everything that an interruption has left. */
  async clear(): Promise<void> {
    if (!existsSync(this.places)) return;
    for (const name of readdirSync(this.places)) {
      await this.letGo(join(this.places, name));
    }
  }

  /**
   * "busy" when it has to wait until those have ended who only read, and "changed" when somebody else has
   * written to the disk since the check.
   */
  private async enter(
    uuid: string,
    { name, mayWrite, signal }: Opening,
  ): Promise<OpenDisk | "busy" | "changed"> {
    if (signal?.aborted) throw stoppedProblem();
    const id = uuid.toLowerCase();
    let disk = this.users.get(id);
    if (disk?.isReadOnly && mayWrite) return "busy";
    if (!disk) {
      const folder = join(this.places, id);
      // It may still be there from before it was pulled out.
      await this.letGo(folder);
      const device = this.deviceOf(uuid, name);
      const isExfat = (await this.formatOf(device)) === "exfat";
      if (mayWrite) {
        if (await isInUse(device)) throw mountedElsewhere(name);
        if (!this.isStillGood(uuid)) return "changed";
      }
      const isReadOnly = !mayWrite;
      await this.mount(device, folder, { name, isReadOnly, isExfat });
      // From now on, nobody else can write to it. ext4 writes to a disk by itself when it's mounted.
      if (mayWrite && isExfat && !this.isStillGood(uuid)) {
        await this.letGo(folder);
        return "changed";
      }
      disk = { folder, isReadOnly: !mayWrite, count: 0 };
      this.users.set(id, disk);
    }
    disk.count++;
    return disk;
  }

  private async leave(uuid: string, name: string): Promise<void> {
    const id = uuid.toLowerCase();
    const disk = this.users.get(id);
    if (!disk || --disk.count > 0) return;
    this.users.delete(id);
    const { folder, isReadOnly } = disk;
    const checked = this.checked.get(id);
    const before = this.momentOf(uuid);
    if (!isReadOnly) this.checked.delete(id);
    // Only then is everything really on the disk.
    const { code } = await this.run(["umount", folder], {
      timeoutMs: 60 * 60_000,
    });
    if (code !== 0) {
      await this.letGo(folder);
      throw new TargetProblem(
        "other",
        `The disk "${name}" couldn't be closed properly, so the last backup on it may be incomplete. Leave it plugged in, and start the backup again.`,
      );
    }
    await rmdir(folder).catch(() => {});
    if (isReadOnly || !checked) return;
    // To unmount also works when the disk is gone. Then not everything is on it.
    const now = this.momentOf(uuid);
    if (now && now.since === before?.since && now.since === checked.since) {
      this.checked.set(id, { ...now, isGood: true });
    }
  }

  private async mount(
    device: string,
    folder: string,
    {
      name,
      isReadOnly,
      isExfat,
    }: { name: string; isReadOnly: boolean; isExfat: boolean },
  ): Promise<void> {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const options = [
      ...["nosuid", "nodev", "noexec", "noatime"],
      ...(isReadOnly ? ["ro"] : []),
      // Without it, the driver for exFAT leaves new names half written for a while. Each of eight disks
      // that were pulled out in the middle of a backup had errors then, and with it none of them.
      ...(isExfat ? ["dirsync"] : []),
    ];
    const { code, error } = await this.run(
      ["mount", "-o", options.join(","), device, folder],
      { timeoutMs: 10 * 60_000 },
    );
    if (code === 0) return;
    await rmdir(folder).catch(() => {});
    if (/already mounted|busy/i.test(error)) throw mountedElsewhere(name);
    throw /unknown filesystem/i.test(error)
      ? unusable(name)
      : new TargetProblem(
          "other",
          `The disk "${name}" can't be opened, and may be damaged. Linux says: ${error.trim().split("\n")[0]}`,
        );
  }

  /** Throws when somebody could lose something because of a new file there. */
  private async requireGood(uuid: string, opening: Opening): Promise<void> {
    const { name, signal, onCheck } = opening;
    const id = uuid.toLowerCase();
    const user = this.users.get(id);
    // Others write to it already.
    if (user && !user.isReadOnly) return;
    const device = this.deviceOf(uuid, name);
    if (!user && (await isInUse(device))) throw mountedElsewhere(name);
    const checked = this.checked.get(id);
    const now = this.momentOf(uuid);
    if (now && checked && isSameMoment(checked, now)) {
      if (checked.isGood) return;
      throw errorsOn(name);
    }
    const format = await this.formatOf(device);
    if (!format) {
      // A disk that can't be read everywhere can also be exFAT.
      throw problem(
        `The disk "${name}" can't be read, and may be damaged. Check it on another computer.`,
      );
    }
    if (!usable.includes(format)) throw unusable(name);
    if (format !== "exfat") {
      // With a journal, a disk is as good after it was pulled out as before.
      if (now) this.checked.set(id, { ...now, isGood: true });
      return;
    }
    onCheck?.();
    let found;
    try {
      found = await checkExfat(device, {
        ...{ run: this.run, folder: this.temporary },
        ...(signal && { signal }),
      });
    } catch (error) {
      if (signal?.aborted) throw stoppedProblem();
      throw error;
    }
    if (found === "gone") {
      throw new TargetProblem(
        "other",
        `The disk "${name}" is gone. Plug it in again, then start the backup again.`,
      );
    }
    if (found === "no room") {
      throw new TargetProblem(
        "other",
        `This machine has too little space to check the disk "${name}". Free up some space on it, then start the backup again.`,
      );
    }
    if (found === "no programs") {
      throw new TargetProblem(
        "other",
        `This machine can't check the disk "${name}" yet. Update its system, then start the backup again.`,
      );
    }
    const isGood = found === "good";
    if (now) this.checked.set(id, { ...now, isGood });
    if (!isGood) throw errorsOn(name);
  }

  private isStillGood(uuid: string): boolean {
    const checked = this.checked.get(uuid.toLowerCase());
    const now = this.momentOf(uuid);
    return Boolean(checked?.isGood && now && isSameMoment(checked, now));
  }

  /** Such as "exfat". Undefined when nobody can tell. */
  private async formatOf(device: string): Promise<string | undefined> {
    const { out } = await this.run([
      ...["blkid", "--probe", "--output", "value"],
      ...["--match-tag", "TYPE", device],
    ]);
    return out.trim() || undefined;
  }

  /** Also works when the disk is gone. */
  private async letGo(folder: string): Promise<void> {
    while (isMountPoint(folder)) {
      const { code, error } = await this.run(["umount", "--lazy", folder]);
      if (code !== 0) throw new Error(`Couldn't unmount ${folder}: ${error}`);
    }
    await rmdir(folder).catch(() => {});
  }

  private momentOf(uuid: string): Moment | undefined {
    const link = this.linkOf(uuid);
    if (!link) return undefined;
    try {
      // Linux makes the link anew each time.
      const { ctimeMs: since } = lstatSync(link);
      const name = basename(realpathSync(link));
      const counts = readFileSync(`/sys/class/block/${name}/stat`, "utf8");
      return { since, writes: Number(counts.trim().split(/\s+/)[4]) };
    } catch {
      // It's gone in this moment.
      return undefined;
    }
  }

  private deviceOf(uuid: string, name: string): string {
    const link = this.linkOf(uuid);
    if (link) return realpathSync(link);
    throw new TargetProblem(
      "unreachable",
      `The disk "${name}" isn't plugged in.`,
    );
  }

  private linkOf(uuid: string): string | undefined {
    // Those of Windows are in capital letters.
    return [uuid, uuid.toLowerCase(), uuid.toUpperCase()]
      .map((one) => join(this.links, one))
      .find((link) => existsSync(link));
  }
}

const isSameMoment = (a: Moment, b: Moment) =>
  a.since === b.since && a.writes === b.writes;

/** Whether it's mounted, or something else has it for itself. */
async function isInUse(device: string): Promise<boolean> {
  try {
    await (await open(device, constants.O_RDONLY | constants.O_EXCL)).close();
    return false;
  } catch (error) {
    // When there is something else wrong, to mount it fails as well, and says why.
    return (error as NodeJS.ErrnoException).code === "EBUSY";
  }
}

/** Ends early when somebody doesn't want to wait any more. The work itself goes on. */
async function untilStopped<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return await work;
  const stopped = Promise.withResolvers<never>();
  const stop = () => stopped.reject(stoppedProblem());
  if (signal.aborted) stop();
  signal.addEventListener("abort", stop, { once: true });
  try {
    return await Promise.race([work, stopped.promise]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

const problem = (text: string) => new TargetProblem("other", text);
const mountedElsewhere = (name: string) =>
  problem(
    `The disk "${name}" is mounted somewhere else on this machine. Unmount it there, then try again.`,
  );
const errorsOn = (name: string) =>
  problem(
    `The disk "${name}" has errors. Copy your own files from it, then repair it on a Windows PC or Mac.`,
  );
export const unusable = (name: string) =>
  problem(
    `The disk "${name}" has a format that backups can't be written to. Use a disk with exFAT, ext4 or XFS, or add a partition with one of these to this disk. Its other files can stay.`,
  );
