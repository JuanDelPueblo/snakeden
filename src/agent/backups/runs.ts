import type { BackupTarget, Keep } from "../../config/backup.ts";
import { shorten } from "../store.ts";
import { HelperProblem, type Step } from "../system.ts";
import type { Freezer } from "./frozen.ts";
import type { Gate } from "./gate.ts";
import { dataFolder, isSame, manifestFile, nameOf, tagOf } from "./layout.ts";
import type { OpenRepository } from "./repositories.ts";
import { type Backup, type Restic, TargetProblem } from "./restic.ts";
import { isOld, partsFor } from "./schedule.ts";
import type { BackupState, TargetState } from "./state.ts";
import { BackupProblem, type BackupResult, type Item } from "./types.ts";

const week = 7 * 24 * 3_600_000;
const day = 24 * 3_600_000;

type RunOptions = {
  target: BackupTarget;
  items: Item[];
  /** Names what is read at the same time as this. */
  slot: string;
  open: (signal: AbortSignal) => Promise<OpenRepository>;
  freezer: Freezer;
  state: BackupState;
  gate: Gate;
  signal: AbortSignal;
  /** Set when it was ended early. */
  stopped: () => Stopped | undefined;
  step: Step;
};
/** The machine goes down, somebody has asked for it, or the disk was pulled out. */
export type Stopped = "hold" | "person" | "pulled";
type ResultItem = BackupResult["items"][number];

/**
 * Backs up everything that goes to one target. A backup only counts as good when the target afterwards has
 * all that it should have: restic itself doesn't notice when files that it wrote earlier are gone.
 */
export async function runBackup(options: RunOptions): Promise<BackupResult> {
  const { target, state, step, signal } = options;
  const { name } = target;
  const startedAt = new Date().toISOString();
  const id = crypto.randomUUID();
  state.updateTarget(name, { startedAt });
  const items: ResultItem[] = [];
  const notes: string[] = [];
  let failure: unknown;
  let good: TargetState["good"] = [];
  try {
    step("Opening the target");
    const opened = await options.open(signal);
    try {
      const { restic } = opened;
      const known = await options.gate.share(async () => {
        const known = await restic.backups();
        await saveAll(options, restic, known, items);
        return known;
      });
      good = await options.gate.alone(async () => {
        const good = await confirm(options, restic, items);
        await lookAfter(options, restic, known, notes);
        return good;
      });
    } finally {
      // Only then is everything on a disk that somebody is about to take away.
      await opened.close();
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
  const before = state.target(name);
  const others = before.good.filter(
    (one) => !good.some(({ item }) => isSame(item, one.item)),
  );
  state.updateTarget(name, {
    endedAt,
    results: [result, ...before.results],
    good: failure ? before.good : [...good, ...others].slice(0, 1000),
    ...(succeeded && { goodAt: startedAt }),
    // To stop it says nothing about the target.
    ...((!stopped || stopped === "pulled") && {
      failures: succeeded ? 0 : (before.failures ?? 0) + 1,
    }),
  });
  return result;
}

async function saveAll(
  options: RunOptions,
  restic: Restic,
  known: Backup[],
  results: ResultItem[],
): Promise<void> {
  const { items, step, target } = options;
  let hasMadeSpace = false;
  const again: Item[] = [];
  const save = async (item: Item, isLast: boolean) => {
    try {
      const saved = await saveOne(options, restic, item, known);
      if (saved) results.push(saved);
    } catch (error) {
      if (error instanceof TargetProblem && error.kind !== "other") {
        if (error.kind !== "full" || hasMadeSpace) throw error;
        hasMadeSpace = true;
        step("Making space");
        await makeSpace(target.keep, restic, known, items);
        await save(item, isLast);
        return;
      }
      // One app must not keep the others from their backup. It gets a second chance at the end.
      if (!isLast) again.push(item);
      else results.push({ item, problem: explain(error, options) });
    }
  };
  for (const item of items) await save(item, false);
  for (const item of again) await save(item, true);
}

async function saveOne(
  { freezer, slot, signal, step }: RunOptions,
  restic: Restic,
  item: Item,
  known: Backup[],
): Promise<ResultItem | undefined> {
  const title = `Backing up ${nameOf(item)}`;
  step(title);
  try {
    const frozen = await freezer.freeze(item, slot, signal);
    // It was removed in the meantime.
    if (!frozen) return undefined;
    const { folder, manifest } = frozen;
    const last = known.find(
      (one) => isSame(one.item, item) && !one.isIncomplete,
    );
    const saved = await restic.backUp(
      folder,
      [dataFolder, manifestFile],
      tagOf(item),
      last?.id,
      (part) => step(`${title}, ${Math.floor(part * 100)} %`),
    );
    const { id: backup, bytes, addedBytes, files, problems } = saved;
    known.unshift({
      ...{ id: backup, at: manifest.at, item, bytes, files },
      isIncomplete: problems.length > 0,
    });
    const result = { item, backup, bytes, addedBytes };
    if (problems.length > 0) {
      const text = shorten(problems.slice(0, 3).join(" "), 500);
      return { ...result, problem: `Some files couldn't be read. ${text}` };
    }
    // The manifest is one more.
    const wanted = manifest.content.files + 1;
    if (files !== wanted) {
      return {
        ...result,
        problem: `There are ${wanted} files, but ${files} were saved.`,
      };
    }
    const isSmall =
      (last?.bytes ?? 0) > 100 * 1024 * 1024 && bytes < last!.bytes! / 10;
    const note = isSmall
      ? "It has less than a tenth of the data that it had the last time."
      : frozen.note;
    return { ...result, ...(note && { note }) };
  } finally {
    await freezer.thaw(item, slot);
  }
}

/** Compares the target with what it should have, and answers with the backups that can be trusted. */
async function confirm(
  { target, state, step, signal }: RunOptions,
  restic: Restic,
  items: ResultItem[],
): Promise<TargetState["good"]> {
  step("Checking that everything is there");
  const damage = await findDamage(restic);
  signal.throwIfAborted();
  if (damage) {
    state.updateTarget(target.name, { damage });
    throw new BackupProblem(damagedWords(target.name));
  }
  // Damage inside of files is only found by reading them, which this check doesn't do.
  if (state.target(target.name).damage) {
    throw new BackupProblem(damagedWords(target.name));
  }
  const at = new Date().toISOString();
  return items.flatMap(({ item, backup, bytes = 0, problem }) =>
    backup && !problem ? [{ item, at, backup, bytes }] : [],
  );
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
  restic: Restic,
  known: Backup[],
  notes: string[],
): Promise<void> {
  const { name, keep } = target;
  const now = new Date();
  try {
    const clock = clockProblem(known, now, name);
    state.updateTarget(name, { clock });
    const { prunedAt, checkedAt, checkedPart = 0 } = state.target(name);
    // With a wrong clock, the newest backups could look like the oldest.
    if (!clock && isOld(prunedAt, now, week)) {
      step("Removing old backups");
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
        ...(damage && { damage }),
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

/** Drops what is too old before its time, because nothing new fits. */
async function makeSpace(
  keep: Keep,
  restic: Restic,
  known: Backup[],
  items: Item[],
): Promise<void> {
  const tags = tagsIn(known).filter((tag) =>
    items.some((item) => tagOf(item) === tag),
  );
  if (!clockProblem(known, new Date(), "")) await restic.forget(tags, keep);
  await restic.prune({ isFull: true });
}

const tagsIn = (known: Backup[]) => [
  ...new Set(known.map(({ item }) => tagOf(item))),
];

function clockProblem(
  known: Backup[],
  now: Date,
  name: string,
): string | undefined {
  const newest = Math.max(0, ...known.map(({ at }) => Date.parse(at)));
  if (newest < now.getTime() + day) return undefined;
  const date = new Date(newest).toISOString().slice(0, 10);
  return `A backup in "${name}" is from ${date}, which is in the future. Check the date of this machine. Until then, old backups stay.`;
}

function explain(error: unknown, { stopped }: RunOptions): string {
  const why = stopped();
  if (why === "person") return "Somebody stopped it.";
  if (why === "hold") return "It was interrupted. It starts again by itself.";
  return why === "pulled"
    ? "The disk was pulled out before the backup was done. Plug it in again."
    : errorText(error);
}

/** The message for a person. Everything else is for the log. */
export function errorText(error: unknown): string {
  if (error instanceof HelperProblem) return error.message;
  console.error("A backup went wrong:", error);
  const { message } = error as Partial<Error>;
  return message && /no space left|ENOSPC/i.test(message)
    ? "The disk of this machine is full. Free some space, and try again."
    : "Something unexpected went wrong. The log of the agent says more.";
}
