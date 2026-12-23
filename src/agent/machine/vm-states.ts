import { constants } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Run } from "../run.ts";
import type { Step } from "../system.ts";
import type { Paths } from "./files.ts";
import { ask, lines, must } from "./programs.ts";
import { MachineProblem, type VmSavedState } from "./types.ts";
import { sizeOf } from "./vm-disks.ts";

/** On a snapshot: why it was saved. Without it, nothing here touches one. */
const property = "snakeden:saved";
/** On a disk while it's half of what it was and half of what it will be. No backup may copy that. */
export const halfProperty = "snakeden:half";
const prefix = "snakeden-saved-";
const ours = /^snakeden-saved-(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/;
/** What the den shows at most. */
const mostStates = 100;
/** After this many, somebody has to delete one. The one before going back is always saved. */
const enoughStates = 50;

/** The earlier states of the disks of VMs, newest first, by the name of the volume. */
export async function readStates(
  disks: string[],
  run: Run,
): Promise<Map<string, VmSavedState[]>> {
  const found = new Map<string, VmSavedState[]>(disks.map((one) => [one, []]));
  if (disks.length === 0) return found;
  const out = await ask(run, [
    ...["zfs", "get", "-H", "-d", "1", "-t", "snapshot"],
    ...["-o", "name,value", property, ...disks],
  ]);
  for (const line of lines(out)) {
    const [name = "", reason = "-"] = line.split("\t");
    const [disk = "", snapshot = ""] = name.split("@");
    const [, year, month, day, hour, minute, second] =
      ours.exec(snapshot) ?? [];
    if (!year || reason === "-") continue;
    found.get(disk)?.push({
      id: snapshot.slice(prefix.length),
      at: `${year}-${month}-${day}T${hour}:${minute}:${second}.000Z`,
      ...(reason === "undo" && { isBeforeUndo: true }),
    });
  }
  for (const [disk, states] of found) {
    const newest = states.toSorted((a, b) => b.at.localeCompare(a.at));
    found.set(disk, newest.slice(0, mostStates));
  }
  return found;
}

export async function saveState(
  vm: string,
  disk: string,
  reason: "person" | "undo",
  run: Run,
  now: Date,
): Promise<void> {
  const known = (await readStates([disk], run)).get(disk) ?? [];
  const nameAt = (ms: number) =>
    new Date(ms).toISOString().replace(/[-:]|\.\d+/g, "");
  let at = now.getTime();
  if (reason === "person" && known.length >= enoughStates) {
    throw new MachineProblem(
      `${vm} has ${known.length} earlier states already. Delete one first.`,
    );
  }
  // Two can be saved in one second.
  while (known.some(({ id }) => id === nameAt(at))) at += 1000;
  await must(
    run,
    [
      ...["zfs", "snapshot", "-o", `${property}=${reason}`],
      `${disk}@${prefix}${nameAt(at)}`,
    ],
    `Couldn't save the state of ${vm}. Its pool may not have enough free space.`,
  );
}

/** Only one that was saved here, and only while it's there. */
async function find(vm: string, disk: string, id: string, run: Run) {
  const states = (await readStates([disk], run)).get(disk);
  if (!states?.some((one) => one.id === id)) {
    throw new MachineProblem(`This state of ${vm} isn't there anymore.`);
  }
  return `${prefix}${id}`;
}

export async function deleteState(
  vm: string,
  disk: string,
  id: string,
  run: Run,
): Promise<void> {
  const snapshot = await find(vm, disk, id, run);
  await must(
    run,
    ["zfs", "destroy", `${disk}@${snapshot}`],
    `Couldn't delete this state of ${vm}. Something else may be made from it.`,
  );
}

/**
 * Makes the disk of a VM that is off what it was. It copies the blocks that differ, instead of
 * "zfs rollback", which deletes every newer state, and instead of a clone, which would be another volume
 * that the copies in the backups don't know.
 */
export async function copyBack(
  vm: string,
  disk: string,
  id: string,
  run: Run,
  { dev }: Pick<Paths, "dev">,
  step: Step,
): Promise<void> {
  const snapshot = await find(vm, disk, id, run);
  const sentence = `Couldn't read the earlier state of ${vm}.`;
  const size = await sizeOf(disk, run);
  await must(run, ["zfs", "set", `${halfProperty}=yes`, disk], sentence);
  await must(run, ["zfs", "set", "snapdev=visible", disk], sentence);
  try {
    const from = join(dev, "zvol", `${disk}@${snapshot}`);
    for (let waited = 0; !existsSync(from); waited += 200) {
      if (waited > 30_000) throw new MachineProblem(sentence);
      await sleep(200);
    }
    step("Putting the earlier state back");
    await copyDifferences(from, join(dev, "zvol", disk), (done) => {
      const percent = size ? Math.floor((done / size) * 10) * 10 : 0;
      if (percent > 0 && percent < 100) {
        step(`Putting the earlier state back, ${percent} %`);
      }
    });
    await must(
      run,
      ["zfs", "inherit", halfProperty, disk],
      `The disk of ${vm} is what it was, but ZFS doesn't answer.`,
    );
  } finally {
    await run(["zfs", "inherit", "snapdev", disk]).catch(() => {});
  }
}

const chunk = 4 * 2 ** 20;
/** What is written at once. Smaller ones would save space, and larger ones time. */
const piece = 64 * 1024;

/** Only writes what differs, because everything written takes space again. */
export async function copyDifferences(
  from: string,
  to: string,
  tell: (done: number) => void = () => {},
): Promise<void> {
  const source = await open(from, "r");
  let target: FileHandle | undefined;
  try {
    // This only keeps out what asks for the same, such as a file system that is mounted. A VM doesn't, so
    // whoever calls this has made sure that none runs on the disk.
    target = await open(to, constants.O_RDWR | constants.O_EXCL);
    const wanted = Buffer.alloc(chunk);
    const there = Buffer.alloc(chunk);
    let toldAt = 0;
    for (let at = 0; ;) {
      const now = await fill(target, there, at);
      if (now === 0) break;
      // The disk may have grown since then, and what came with that was empty.
      const old = await fill(source, wanted, at);
      wanted.fill(0, old, now);
      for (let start = 0; start < now; start += piece) {
        const end = Math.min(start + piece, now);
        const next = wanted.subarray(start, end);
        if (next.equals(there.subarray(start, end))) continue;
        for (let done = 0; done < next.length;) {
          const { bytesWritten } = await target.write(
            ...([next, done, next.length - done, at + start + done] as const),
          );
          done += bytesWritten;
        }
      }
      at += now;
      if (at - toldAt >= 2 ** 30) tell((toldAt = at));
    }
    await target.sync();
  } finally {
    await source.close();
    await target?.close();
  }
}

/** Reads until the buffer is full or the end is reached. */
async function fill(file: FileHandle, into: Buffer, at: number) {
  let read = 0;
  while (read < into.length) {
    const { bytesRead } = await file.read(
      ...([into, read, into.length - read, at + read] as const),
    );
    if (bytesRead === 0) break;
    read += bytesRead;
  }
  return read;
}
