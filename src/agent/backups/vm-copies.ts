import type { Run } from "../run.ts";
import type { Step } from "../system.ts";
import { BackupProblem } from "./types.ts";
import { type Mark, Zfs, ZfsError } from "./zfs.ts";

/** On a copy: which volume it's of. Without it, nothing here touches a dataset. */
const property = "snakeden:copy-of";
const ours = /^snakeden-copy-\d{8}T\d{6}Z$/;

export type VmCopy = {
  name: string;
  /** The volume with the disk, such as "tank/vms/dev". */
  disk: string;
  /** The dataset for the copies, in another pool. */
  to: string;
  /** How many snapshots the copy keeps. */
  keep: number;
};

/**
 * Copies the disks of VMs to another pool with ZFS itself, which only sends the blocks that have changed.
 * Restic would have to read the whole disk each time.
 */
export class VmCopies {
  private readonly zfs: Zfs;

  constructor(run: Run) {
    this.zfs = new Zfs(run);
  }

  async copy(vm: VmCopy, step: Step, signal?: AbortSignal): Promise<void> {
    try {
      await this.copyOnce(vm, step, signal);
    } catch (error) {
      if (!(error instanceof ZfsError)) throw error;
      throw new BackupProblem(wordsFor(vm, error.message));
    }
  }

  private async copyOnce(vm: VmCopy, step: Step, signal?: AbortSignal) {
    const { zfs } = this;
    const { disk } = vm;
    const to = `${vm.to}/${vm.name}`;
    if ((await zfs.property(disk, "type")) !== "volume") {
      throw new BackupProblem(
        `The disk ${disk} isn't there. Check that its pool is open.`,
      );
    }
    await this.finishPartial(vm, to, step, signal);

    let known = await zfs.marksOf(to);
    if (known && (await zfs.property(to, property)) !== disk) {
      throw new BackupProblem(
        `${to} is there already, and it isn't a copy of ${disk}. Rename it, or choose another place.`,
      );
    }
    let base = known && findBase((await zfs.marksOf(disk)) ?? [], known);
    if (known && !base) {
      // Nothing connects them any more. The old copy may be the only good one, so it stays.
      const aside = `${to}-before-${timeName(new Date())}`;
      await zfs.rename(to, aside);
      known = undefined;
      base = undefined;
    }
    if (!known) await zfs.createParents(vm.to);

    step(`Copying the disk of ${vm.name}`);
    const snapshot = nextName(known);
    await zfs.snapshot(disk, snapshot);
    await zfs.send(
      {
        ...{ dataset: disk, snapshot, to },
        ...(base
          ? { since: base }
          : {
              properties: copyProperties(disk),
            }),
      },
      signal,
    );
    await this.tidy(vm, to);
  }

  /** Goes on with a copy that was interrupted, because the first one can take many hours. */
  private async finishPartial(
    { disk, name }: VmCopy,
    to: string,
    step: Step,
    signal?: AbortSignal,
  ): Promise<void> {
    const token = await this.zfs.property(to, "receive_resume_token");
    if (!token) return;
    step(`Going on with the copy of ${name}`);
    try {
      await this.zfs.resume(token, to, signal);
    } catch (error) {
      if (!(error instanceof ZfsError) || signal?.aborted) throw error;
      // Its snapshot is gone, for example. What had arrived before isn't touched by this.
      await this.zfs.forgetPartial(to);
      return;
    }
    if ((await this.zfs.property(to, property)) !== undefined) return;
    // The first copy may lose its properties on the way. What it has says whose it is.
    const marks = (await this.zfs.marksOf(to)) ?? [];
    if (marks.length > 0 && marks.every(isOurs)) {
      await this.zfs.set(to, copyProperties(disk));
    }
  }

  /** Runs after each copy, so what an interrupted one has left goes away with the next. */
  private async tidy({ disk, keep }: VmCopy, to: string): Promise<void> {
    const { zfs } = this;
    const copies = ((await zfs.marksOf(to)) ?? []).filter(isOurs);
    const newest = copies.at(-1);
    if (!newest) throw new BackupProblem(`The copy didn't arrive in ${to}.`);
    const marks = ((await zfs.marksOf(disk)) ?? []).filter(isOurs);
    const has = (isBookmark: boolean) =>
      marks.some(
        (one) => one.guid === newest.guid && one.isBookmark === isBookmark,
      );
    // It's enough for the next copy, and unlike a snapshot, it keeps no old blocks.
    if (!has(true) && has(false)) await zfs.bookmark(disk, newest.name);
    for (const { name, isBookmark, guid } of marks) {
      if (!isBookmark) await zfs.destroySnapshot(disk, name);
      else if (guid !== newest.guid) await zfs.destroyBookmark(disk, name);
    }
    for (const { name } of copies.slice(0, -Math.max(keep, 1))) {
      await zfs.destroySnapshot(to, name);
    }
  }
}

const copyProperties = (disk: string) => ({
  // If somebody wrote to it, the next part wouldn't fit any more.
  readonly: "on",
  [property]: disk,
});

const isOurs = ({ name }: Mark) => ours.test(name);

/** The newest state that both sides know. The copy must have nothing newer than that. */
function findBase(source: Mark[], copy: Mark[]): Mark | undefined {
  const newest = copy.findLast(({ isBookmark }) => !isBookmark);
  if (!newest) return undefined;
  const same = source.filter(({ guid }) => guid === newest.guid);
  return same.find(({ isBookmark }) => !isBookmark) ?? same[0];
}

/** After the newest one, even when the clock went back. */
function nextName(known: Mark[] | undefined): string {
  const now = `snakeden-copy-${timeName(new Date())}`;
  const last = known?.filter(isOurs).at(-1)?.name;
  if (!last || last < now) return now;
  const [, year, month, day, hour, minute, second] =
    /(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(last)!;
  const time = Date.parse(
    `${year}-${month}-${day}T${hour}:${minute}:${second}Z`,
  );
  return `snakeden-copy-${timeName(new Date(time + 1000))}`;
}

const timeName = (date: Date) => date.toISOString().replace(/[-:]|\.\d+/g, "");

function wordsFor({ name, to }: VmCopy, message: string): string {
  if (/out of space|no space|quota exceeded/i.test(message)) {
    return `The pool with ${to} is full. Free some space there, or keep fewer copies.`;
  }
  if (/has been modified/i.test(message)) {
    return `The copy of the disk of ${name} in ${to} was changed, so nothing new fits to it. Rename it, and a new copy begins.`;
  }
  if (/no such pool|dataset does not exist/i.test(message)) {
    return `${to} can't be reached. Check that its pool is open.`;
  }
  return `ZFS says: ${message.split("\n")[0]?.slice(0, 300)}`;
}
