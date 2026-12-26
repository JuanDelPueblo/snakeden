import { halfProperty } from "../machine/vm-states.ts";
import type { Run } from "../run.ts";
import type { Step } from "../system.ts";
import { BackupProblem } from "./types.ts";
import { type Mark, Zfs, ZfsError } from "./zfs.ts";

/** On a copy: which volume it's of. Without it, nothing here touches a dataset. */
export const copyProperty = "snakeden:copy-of";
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

/** A snapshot of the copy of one VM disk, which can be restored to a new disk. */
export type VmCopyPoint = { name: string; guid: string; at: string };

const simpleName = /^[a-z0-9-]+$/;

/**
 * Copies the disks of VMs to another pool with ZFS itself, which only sends the blocks that have changed.
 * Restic would have to read the whole disk each time. What is interrupted leaves nothing in the copy and
 * begins again the next time. Nothing here renames or deletes a copy.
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

  /** The copy's recognized snapshots of this disk, newest first. */
  async list(vm: VmCopy): Promise<VmCopyPoint[]> {
    try {
      const marks = await this.copyMarks(vm, true);
      return marks
        .filter(
          ({ name, guid, isBookmark }) =>
            !isBookmark && guid !== "" && ours.test(name),
        )
        .map(({ name, guid }) => ({ name, guid, at: atOf(name) }))
        .sort((a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
    } catch (error) {
      if (!(error instanceof ZfsError)) throw error;
      throw new BackupProblem(wordsFor(vm, error.message));
    }
  }

  /**
   * Restores one snapshot of the copy to a new zvol next to the original disk. The original is
   * never needed, and nothing is overwritten or removed.
   */
  async restore(
    vm: VmCopy,
    request: { snapshot: string; guid: string; disk: string },
    step: Step,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      await this.restoreOnce(vm, request, step, signal);
    } catch (error) {
      if (!(error instanceof ZfsError)) throw error;
      throw new BackupProblem(restoreWordsFor(vm, request.disk, error.message));
    }
  }

  private async restoreOnce(
    vm: VmCopy,
    request: { snapshot: string; guid: string; disk: string },
    step: Step,
    signal?: AbortSignal,
  ): Promise<void> {
    const { zfs } = this;
    const { disk, name } = vm;
    const target = request.disk;
    const to = placeOf(vm);
    if (target === disk) {
      throw new BackupProblem(
        `${disk} is the disk of ${name}. Choose a new name next to it for the restored disk.`,
      );
    }
    const slash = disk.lastIndexOf("/");
    const parent = slash < 0 ? "" : disk.slice(0, slash);
    const targetSlash = target.lastIndexOf("/");
    const targetParent = targetSlash < 0 ? "" : target.slice(0, targetSlash);
    const targetName = target.slice(targetSlash + 1);
    if (!parent || targetParent !== parent) {
      throw new BackupProblem(
        `The restored disk has to be next to ${disk}, in ${parent || "the same dataset"}.`,
      );
    }
    if (!simpleName.test(targetName)) {
      throw new BackupProblem(
        `The name "${targetName}" for the restored disk can only use lowercase letters, numbers, and hyphens.`,
      );
    }
    if (!ours.test(request.snapshot)) {
      throw new BackupProblem(
        `That isn't a snapshot that SnakeDen made of ${name}. Choose one from the list.`,
      );
    }
    const marks = await this.copyMarks(vm, false);
    const source = marks.find(
      ({ name, isBookmark }) => !isBookmark && name === request.snapshot,
    );
    if (!source) {
      throw new BackupProblem(
        `The copy of ${name} in ${to} doesn't have the snapshot ${request.snapshot} any more. Choose one from the list.`,
      );
    }
    if (!source.guid || source.guid !== request.guid) {
      throw new BackupProblem(
        `The snapshot ${request.snapshot} of ${name} has changed. Choose it again from the list.`,
      );
    }
    if ((await zfs.property(target, "type")) !== undefined) {
      throw new BackupProblem(
        `${target} is already there. Choose a name that isn't in use.`,
      );
    }
    // A replacement pool can be empty. Recreate the parent datasets without creating a blank disk.
    await zfs.createParents(parent);
    step(`Restoring the disk of ${name}`);
    await zfs.send(
      {
        dataset: to,
        snapshot: request.snapshot,
        to: target,
        properties: { readonly: "off" },
      },
      signal,
    );
    const received = await zfs.marksOf(target);
    const gotIt = received?.some(
      ({ name, guid, isBookmark }) =>
        !isBookmark && name === request.snapshot && guid === request.guid,
    );
    if (!gotIt) {
      throw new BackupProblem(
        `The restored disk ${target} didn't get the snapshot ${request.snapshot} of ${name}.`,
      );
    }
    if ((await zfs.property(target, "type")) !== "volume") {
      throw new BackupProblem(
        `The restored disk ${target} isn't a usable volume.`,
      );
    }
    const size = await zfs.property(target, "volsize");
    if (!size || !/^[1-9]\d*$/.test(size)) {
      throw new BackupProblem(
        `The restored disk ${target} isn't a usable volume.`,
      );
    }
    if ((await zfs.property(target, "readonly")) !== "off") {
      throw new BackupProblem(`The restored disk ${target} is read-only.`);
    }
    if ((await zfs.property(target, copyProperty)) !== undefined) {
      throw new BackupProblem(
        `The restored disk ${target} is still marked as a backup copy.`,
      );
    }
    if (!(await zfs.waitForDevice(target))) {
      throw new BackupProblem(
        `ZFS restored ${target}, but its device didn't appear. Check the disk before retrying.`,
      );
    }
  }

  /** The copy's marks, after checking that its dataset is really a copy of this disk. */
  private async copyMarks(vm: VmCopy, allowMissing: boolean): Promise<Mark[]> {
    const { zfs } = this;
    const to = placeOf(vm);
    const type = await zfs.property(to, "type");
    if (type === undefined) {
      if (allowMissing) return [];
      throw new BackupProblem(
        `The copy of ${vm.name} in ${to} isn't there yet. Back it up first.`,
      );
    }
    if (
      type !== "volume" ||
      (await zfs.property(to, copyProperty)) !== vm.disk
    ) {
      throw new BackupProblem(
        `${to} isn't a copy of the disk of ${vm.name} in ${vm.disk}.`,
      );
    }
    return (await zfs.marksOf(to)) ?? [];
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
    if ((await zfs.property(disk, halfProperty)) === "yes") {
      throw new BackupProblem(
        `${vm.name} is going back to a snapshot, so its disk is incomplete. The next backup copies it.`,
      );
    }
    const known = await zfs.marksOf(to);
    if (known && (await zfs.property(to, copyProperty)) !== disk) {
      throw new BackupProblem(
        `${to} is there already, and it isn't a copy of ${disk}. Rename it, or choose another place.`,
      );
    }
    const base = known && findBase(to, disk, await zfs.marksOf(disk), known);
    await this.tidySource(disk, base);
    if (!known) await zfs.createParents(vm.to);

    step(`Copying the disk of ${vm.name}`);
    const snapshot = nextName(known);
    await zfs.snapshot(disk, snapshot);
    try {
      const properties = {
        // If somebody wrote to it, the next part wouldn't fit any more.
        readonly: "on",
        [copyProperty]: disk,
      };
      await zfs.send(
        {
          ...{ dataset: disk, snapshot, to },
          ...(base ? { since: base } : { properties }),
        },
        signal,
      );
    } catch (error) {
      // It keeps old blocks, and there would be one more after each try.
      await zfs.destroySnapshot(disk, snapshot).catch(() => {});
      throw error;
    }
    await this.tidy(vm, to);
  }

  private async tidy({ disk, keep }: VmCopy, to: string): Promise<void> {
    const { zfs } = this;
    const copies = ((await zfs.marksOf(to)) ?? []).filter(isOurs);
    const newest = copies.at(-1);
    const source = (await zfs.marksOf(disk)) ?? [];
    const same = source.filter(({ guid }) => guid === newest?.guid);
    if (!newest || same.length === 0) {
      throw new BackupProblem(`The copy didn't arrive in ${to}.`);
    }
    // It's enough for the next copy, and unlike a snapshot, it keeps no old blocks.
    if (!same.some(({ isBookmark }) => isBookmark)) {
      await zfs.bookmark(disk, newest.name);
    }
    await this.tidySource(disk, { ...newest, isBookmark: true });
    for (const { name } of copies.slice(0, -Math.max(keep, 1))) {
      await zfs.destroySnapshot(to, name);
    }
  }

  /** Removes what earlier copies have left on the disk, except for the one that both sides know. */
  private async tidySource(disk: string, kept: Mark | undefined) {
    for (const mark of ((await this.zfs.marksOf(disk)) ?? []).filter(isOurs)) {
      const { name, guid, isBookmark } = mark;
      if (guid === kept?.guid && isBookmark === kept.isBookmark) continue;
      if (isBookmark) await this.zfs.destroyBookmark(disk, name);
      else await this.zfs.destroySnapshot(disk, name);
    }
  }
}

const isOurs = ({ name }: Mark) => ours.test(name);

const placeOf = ({ to, name }: VmCopy) => `${to}/${name}`;

function atOf(name: string): string {
  const [, year, month, day, hour, minute, second] =
    /^snakeden-copy-(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(name)!;
  return `${year}-${month}-${day}T${hour}:${minute}:${second}Z`;
}

function restoreWordsFor(vm: VmCopy, target: string, message: string): string {
  if (/out of space|no space|quota exceeded/i.test(message)) {
    return `The pool with ${target} is full. Free up some space there.`;
  }
  if (/already exists|destination exists/i.test(message)) {
    return `${target} is already there. Choose a name that isn't in use.`;
  }
  if (/has been modified/i.test(message)) {
    return `The copy of the disk of ${vm.name} in ${vm.to} was changed, so it can't be restored.`;
  }
  if (/no such pool|dataset does not exist/i.test(message)) {
    return `The copy of ${vm.name} in ${vm.to}, or the place for ${target}, isn't there. Check that both pools are open.`;
  }
  return `ZFS says: ${message.split("\n")[0]?.slice(0, 300)}`;
}

/** The newest state that both sides know. ZFS only adds to a copy that has nothing newer. */
function findBase(
  to: string,
  disk: string,
  source: Mark[] = [],
  known: Mark[],
): Mark {
  const copies = known.filter(({ isBookmark }) => !isBookmark);
  const isCommon = (mark: Mark) =>
    isOurs(mark) && source.some(({ guid }) => guid === mark.guid);
  const last = copies.findLastIndex(isCommon);
  if (last < 0) {
    throw new BackupProblem(
      `The copy ${to} and the disk ${disk} have no snapshot in common anymore, so nothing new fits to it. Rename the copy with "zfs rename", and a new one begins.`,
    );
  }
  const inTheWay = copies.slice(last + 1).map(({ name }) => `${to}@${name}`);
  if (inTheWay.length > 0) {
    throw new BackupProblem(
      `Something else has made snapshots of the copy, so nothing new fits to it: ${inTheWay.join(", ")}. Delete them with "zfs destroy", and see to it that no more are made of ${to}.`,
    );
  }
  const { guid } = copies[last]!;
  const same = source.filter((one) => one.guid === guid);
  return same.find(({ isBookmark }) => isBookmark) ?? same[0]!;
}

/** After the newest one, even when the clock went back. */
function nextName(known: Mark[] | undefined): string {
  const last = known?.filter(isOurs).at(-1)?.name ?? "";
  for (let time = Date.now(); ;) {
    const name = `snakeden-copy-${timeName(new Date(time))}`;
    if (name > last) return name;
    const [, year, month, day, hour, minute, second] =
      /(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(last)!;
    const date = `${year}-${month}-${day}T${hour}:${minute}:${second}Z`;
    time = Date.parse(date) + 1000;
  }
}

const timeName = (date: Date) => date.toISOString().replace(/[-:]|\.\d+/g, "");

function wordsFor({ name, to }: VmCopy, message: string): string {
  if (/out of space|no space|quota exceeded/i.test(message)) {
    return `The pool with ${to} is full. Free up some space there, or keep fewer copies.`;
  }
  if (/has been modified/i.test(message)) {
    return `The copy of the disk of ${name} in ${to} was changed, so nothing new fits to it. Rename it, and a new copy begins.`;
  }
  if (/no such pool|dataset does not exist/i.test(message)) {
    return `${to} can't be reached. Check that its pool is open.`;
  }
  return `ZFS says: ${message.split("\n")[0]?.slice(0, 300)}`;
}
