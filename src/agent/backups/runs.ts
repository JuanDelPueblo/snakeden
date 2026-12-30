import type { BackupTarget, Keep } from "../../config/backup.ts";
import { shorten } from "../store.ts";
import { AgentProblem, type Step } from "../system.ts";
import type { Freezer } from "./frozen.ts";
import { dataFolder, isSame, manifestFile, nameOf, tagOf } from "./layout.ts";
import { type OpenRepository, removeHalfWritten } from "./repositories.ts";
import {
  type Backup,
  byAge,
  isFromFuture,
  ownDiskFull,
  type Restic,
  TargetProblem,
} from "./restic.ts";
import { isOld, partsFor } from "./schedule.ts";
import type { BackupState, TargetState } from "./state.ts";
import {
  BackupProblem,
  type BackupResult,
  type Item,
  type ItemRun,
} from "./types.ts";

const week = 7 * 24 * 3_600_000;

type RunOptions = {
  target: BackupTarget;
  items: Item[];
  /** Names what is read at the same time as this. */
  slot: string;
  open: (signal: AbortSignal) => Promise<OpenRepository>;
  freezer: Freezer;
  state: BackupState;
  signal: AbortSignal;
  /** Set when it was ended early. */
  stopped: () => Stopped | undefined;
  step: Step;
  /** Where each item is, by its tag. It's empty again when the run is over. */
  progress: Map<string, ItemRun>;
};
/** The machine goes down, somebody has asked for it, or the disk was pulled out. */
export type Stopped = "hold" | "person" | "pulled";
type ResultItem = BackupResult["items"][number];

/**
 * Backs up everything that goes to one target. A backup only counts as good when the target afterwards has
 * all that it should have: restic itself doesn't notice when files that it wrote earlier are gone.
 */
export async function runBackup(options: RunOptions): Promise<BackupResult> {
  const { target, state, step, signal, progress } = options;
  const { name } = target;
  const startedAt = new Date().toISOString();
  const id = crypto.randomUUID();
  state.updateTarget(name, { startedAt });
  for (const item of options.items) {
    progress.set(tagOf(item), { state: "waiting" });
  }
  const items: ResultItem[] = [];
  const notes: string[] = [];
  let failure: unknown;
  const saved: TargetState["good"] = [];
  try {
    step("Connecting to the backups");
    const opened = await options.open(signal);
    let isSure = false;
    try {
      const { restic } = opened;
      await restic.unlock();
      const known = await restic.backups();
      await saveAll(options, restic, known, items, saved);
      await confirm(options, restic);
      // A kill must not hide what is good, except on a disk, which can still lose it.
      if (target.kind !== "disk") {
        rememberGood(state, name, saved);
        // Looking after the target can take long, and these are done.
        for (const { item } of saved) progress.delete(tagOf(item));
      }
      await lookAfter(options, opened, known, notes);
      isSure = items.every(({ problem }) => !problem) && notes.length === 0;
    } finally {
      // Only then is everything on a disk that somebody is about to take away.
      await opened.close(isSure);
    }
  } catch (error) {
    failure = error;
  }

  const stopped = failure ? options.stopped() : undefined;
  const problems = items.flatMap(({ item, problem }) =>
    problem ? [`${nameOf(item)}: ${problem}`] : [],
  );
  if (failure) problems.unshift(explain(failure, options));
  const succeeded = problems.length === 0;
  const hints = items.flatMap(({ item, note }) =>
    note ? [`${nameOf(item)}: ${note}`] : [],
  );
  const message = (succeeded ? [...hints, ...notes] : problems).join(" ");
  const endedAt = new Date().toISOString();
  const result: BackupResult = {
    ...{ id, target: name, startedAt, endedAt, succeeded },
    ...(stopped === "hold" && { interrupted: true }),
    ...(message && { message: shorten(message, 1500) }),
    items: items.slice(0, 1000),
  };
  if (!failure) rememberGood(state, name, saved);
  progress.clear();
  const before = state.target(name);
  state.updateTarget(name, {
    endedAt,
    results: [result, ...before.results],
    ...(succeeded && { goodAt: startedAt }),
    // To stop it says nothing about the target.
    ...((!stopped || stopped === "pulled") && {
      failures: succeeded ? 0 : (before.failures ?? 0) + 1,
    }),
  });
  return result;
}

function rememberGood(
  state: BackupState,
  name: string,
  saved: TargetState["good"],
): void {
  const others = state
    .target(name)
    .good.filter((one) => !saved.some(({ item }) => isSame(item, one.item)));
  const good = [...saved, ...others].slice(0, 1000);
  state.updateTarget(name, { good });
}

async function saveAll(
  options: RunOptions,
  restic: Restic,
  known: Backup[],
  results: ResultItem[],
  /** Gets the ones that are whole. */
  good: TargetState["good"],
): Promise<void> {
  const { items, step, target, signal, progress } = options;
  let hasMadeSpace = false;
  const again: Item[] = [];
  const save = async (item: Item, isLast: boolean) => {
    const tag = tagOf(item);
    try {
      progress.set(tag, { state: "uploading" });
      const saved = await saveOne(options, restic, item, known);
      if (!saved) {
        progress.delete(tag);
        return;
      }
      const { at, ...result } = saved;
      results.push(result);
      const { bytes = 0, problem, note } = result;
      if (!problem) good.push({ item, at, bytes, ...(note && { note }) });
      progress.set(tag, { state: problem ? "failed" : "uploaded" });
    } catch (error) {
      if (error instanceof TargetProblem && error.kind !== "other") {
        if (error.kind !== "full" || hasMadeSpace) throw error;
        hasMadeSpace = true;
        progress.set(tag, { state: "waiting" });
        step("Making space");
        if (!(await makeSpace(target.keep, restic, known, items))) throw error;
        await save(item, isLast);
        return;
      }
      // Ending a run makes every item after it fail, and that says nothing about them.
      const isFinal = isLast && !signal.aborted;
      progress.set(tag, { state: isFinal ? "failed" : "waiting" });
      // One app must not keep the others from their backup. It gets a second chance at the end.
      if (!isLast) again.push(item);
      else results.push({ item, problem: explain(error, options) });
    }
  };
  for (const item of items) await save(item, false);
  for (const item of again) await save(item, true);
}

async function saveOne(
  { freezer, slot, signal, step, progress }: RunOptions,
  restic: Restic,
  item: Item,
  known: Backup[],
): Promise<(ResultItem & { at: string }) | undefined> {
  const title = `Backing up ${nameOf(item)}`;
  step(title);
  try {
    const frozen = await freezer.freeze(item, slot, signal);
    // It was removed in the meantime.
    if (!frozen) return undefined;
    const { folder, manifest } = frozen;
    const last = byAge(known).find(
      (one) => isSame(one.item, item) && !one.isIncomplete,
    );
    const saved = await restic.backUp(
      folder,
      [dataFolder, manifestFile],
      tagOf(item),
      last?.id,
      (part) => {
        const percent = Math.floor(part * 100);
        progress.set(tagOf(item), { state: "uploading", percent });
        step(`${title}, ${percent} %`);
      },
    );
    const { bytes, addedBytes, files, problems } = saved;
    const { at } = manifest;
    // The manifest is one more.
    const wanted = manifest.content.files + 1;
    let problem: string | undefined;
    if (problems.length > 0) {
      const text = shorten(problems.slice(0, 3).join(" "), 500);
      problem = `Some files couldn't be read. ${text}`;
    } else if (files !== wanted) {
      problem = `${files} files were saved, but there should be ${wanted}.`;
    } else {
      ({ problem } = frozen);
    }
    const backup = problem ? await restic.markIncomplete(saved.id) : saved.id;
    known.unshift({
      ...{ id: backup, at, item, bytes, files },
      isIncomplete: problem !== undefined,
    });
    const isSmall =
      (last?.bytes ?? 0) > 100 * 1024 * 1024 && bytes < last!.bytes! / 10;
    const note = isSmall
      ? "This backup has less than a tenth of the data of the one before."
      : frozen.note;
    return {
      ...{ item, at, backup, bytes, addedBytes },
      ...(problem && { problem }),
      ...(note && { note }),
    };
  } finally {
    await freezer.thaw(item, slot);
  }
}

/** Compares the target with what it should have. When something is missing, nothing in it is good. */
async function confirm(
  { target, state, step, signal }: RunOptions,
  restic: Restic,
): Promise<void> {
  const { name } = target;
  step("Checking that everything is there");
  const damage = await findDamage(restic);
  signal.throwIfAborted();
  const before = state.target(name);
  if (damage) {
    state.updateTarget(name, { damage });
  } else if (before.damage && !before.isDamagedInside) {
    // What was missing is back, for example after a problem with a cable.
    state.updateTarget(name, { damage: undefined });
  }
  if (damage || before.isDamagedInside) {
    throw new BackupProblem(damagedWords(name));
  }
}

const damagedWords = (name: string) =>
  `Some backups in "${name}" are damaged. Repair them, or the new ones can't be trusted either.`;

/** A connection that broke in between looks like damage, so only what two checks find counts. */
export async function findDamage(
  restic: Restic,
  part?: { number: number; of: number },
  onProgress?: (part: number) => void,
): Promise<string | undefined> {
  if (!(await restic.check(part, onProgress))) return undefined;
  const damage = await restic.check(part, onProgress);
  // Without a connection, this throws.
  if (damage) await restic.id();
  return damage;
}

/** Once a week: drops old backups, and reads a part of the data again. */
async function lookAfter(
  { target, state, step, signal }: RunOptions,
  { restic, folder }: OpenRepository,
  known: Backup[],
  notes: string[],
): Promise<void> {
  const { name, keep } = target;
  const now = new Date();
  try {
    const future = known.filter(isFromFuture).map(({ id }) => id);
    state.updateTarget(name, { future: future.slice(0, 1000) });
    const { prunedAt, checkedAt, checkedPart = 0 } = state.target(name);
    // With a wrong clock, the newest backups could look like the oldest.
    if (future.length === 0 && isOld(prunedAt, now, week)) {
      step("Removing old backups");
      if (folder) removeHalfWritten(folder);
      await restic.forget(tagsIn(known), keep);
      await restic.prune();
      state.updateTarget(name, { prunedAt: new Date().toISOString() });
      const bytes = await restic.size();
      state.updateTarget(name, { bytes });
    }
    if (checkedAt === undefined) {
      // Everything there is new.
      state.updateTarget(name, { checkedAt: now.toISOString() });
    } else if (isOld(checkedAt, now, week)) {
      const of = partsFor(target, now);
      const number = (checkedPart % of) + 1;
      const title = "Reading a part of the backups again";
      step(title);
      const damage = await findDamage(restic, { number, of }, (part) =>
        step(`${title}, ${Math.floor(part * 100)} %`),
      );
      signal.throwIfAborted();
      state.updateTarget(name, {
        checkedAt: new Date().toISOString(),
        checkedPart: number,
        ...(damage && { damage, isDamagedInside: true }),
      });
      if (damage) throw new DamageFound(damagedWords(name));
    }
  } catch (error) {
    if (error instanceof DamageFound) throw error;
    // The backups themselves are good. This is tried again after the next one.
    if (signal.aborted) return;
    notes.push(`Tidying up went wrong: ${errorText(error)}`);
  }
}

class DamageFound extends BackupProblem {}

/** Drops what is too old before its time, because nothing new fits. False while somebody restores. */
async function makeSpace(
  keep: Keep,
  restic: Restic,
  known: Backup[],
  items: Item[],
): Promise<boolean> {
  const tags = tagsIn(known).filter((tag) =>
    items.some((item) => tagOf(item) === tag),
  );
  try {
    if (!known.some(isFromFuture)) await restic.forget(tags, keep);
    await restic.prune({ isFull: true });
    return true;
  } catch (error) {
    if (error instanceof TargetProblem && error.kind === "locked") return false;
    throw error;
  }
}

const tagsIn = (known: Backup[]) => [
  ...new Set(known.map(({ item }) => tagOf(item))),
];

function explain(error: unknown, { stopped }: RunOptions): string {
  const why = stopped();
  if (why === "person") return "Somebody stopped it.";
  if (why === "hold")
    return "The backup was interrupted. A new one starts by itself.";
  return why === "pulled"
    ? "The disk was pulled out before the backup was done. Plug it in again."
    : errorText(error);
}

/** The message for a person. Everything else is for the log. */
export function errorText(error: unknown): string {
  if (error instanceof AgentProblem) return error.message;
  console.error("A backup went wrong:", error);
  const { message } = error as Partial<Error>;
  return message && /no space left|ENOSPC/i.test(message)
    ? ownDiskFull
    : "Something unexpected went wrong. The log of the machine has the details.";
}
