import {
  type AppData,
  type AppInstalls,
  type GitChange,
  Problem,
  type Progress,
  type UpdatesDriver,
} from "../../../core/drivers.ts";
import type { Operation } from "../../../core/types.ts";
import {
  type Context,
  findApp,
  needRecord,
  oneLine,
  refuseBusy,
  refuseDuringConfig,
  startFor,
} from "./context.ts";
import { refuseOverlap } from "./folders.ts";
import { needInstaller, readOnce } from "./plan.ts";
import { type AppRecord, type Made, pathOf, runningImages } from "./records.ts";
import type { Removal } from "./shared.ts";
import { isSystem } from "./update.ts";

const MB = 1e6;

/** Whether there is so much more data that the person who agreed to delete it should look again. */
const hasGrown = (bytes: number, seen: number) => bytes > seen * 1.1 + 100 * MB;

type Facts = {
  /** Without the size, which may change a little. */
  key: string;
  title: string;
  machineId: string;
  icon?: string;
  record?: AppRecord;
  changes: GitChange[];
  data?: Removal["data"];
  secrets: number;
};

async function findFacts(context: Context, id: string): Promise<Facts> {
  const { records, den } = context;
  const record = records.get(id);
  const app = findApp(context, id);
  if (!record && !app) {
    throw new Problem("This app doesn't exist anymore.", 404);
  }
  const { machineId, title, icon } = record ?? {
    machineId: app!.machineId,
    title: app!.name,
    icon: app!.icon,
  };
  const isLeft = record !== undefined && records.isLeft(record);
  if (app && !app.removable && (!record || record.stage === "installed")) {
    throw new Problem(
      `${title} can't be removed here, because its files don't belong to it alone or something else needs it.`,
      409,
    );
  }
  const { installs, git } = needInstaller(den, machineId);
  const hasFiles = !record || record.has.includes("files");
  const changes = hasFiles
    ? await findChanges(installs, git, id, record?.made)
    : [];
  const data = await findDataFacts(context, installs, id, record);
  const { made } = record ?? {};
  const stored = made
    ? await installs.findSecrets(Object.values(made.secrets), made.mark)
    : new Map<string, boolean>();
  const secrets = [...stored.values()].filter(Boolean).length;
  // Only what the person decides about. Everything else changes by itself, and nobody could tell why the
  // den asks again: the size of data that stays arrives later than the app, the reason why it stays quotes
  // another system, the order of the files depends on what that one has read, and a file with other apps
  // is a new one whenever one of those changes. The removal takes such a file as it is then.
  const content = JSON.stringify([
    id,
    changes
      .map(({ file, seen, text }) => [file, text === undefined ? seen : ""])
      .sort(([a = ""], [b = ""]) => (a < b ? -1 : 1)),
    made?.data?.path,
    secrets,
    isLeft,
  ]);
  return {
    key: new Bun.CryptoHasher("sha256").update(content).digest("hex"),
    title,
    machineId,
    icon,
    record,
    changes,
    data,
    secrets,
  };
}

/** What a removal would take away. */
export async function describeRemoval(
  context: Context,
  id: string,
): Promise<Removal> {
  const { key, changes, data, secrets, record } = await findFacts(context, id);
  if (record?.made && data?.bytes !== undefined) {
    // Nothing else measures a plain folder.
    const now = context.records.get(id);
    if (now) context.records.save({ ...now, dataBytes: data.bytes });
  }
  const canDelete = data !== undefined && !data.keptBecause;
  return {
    // With the size, because the den has to know later which one the person saw. Without it, nobody was
    // offered to delete the data.
    id: `${key}.${canDelete ? data.bytes : ""}`,
    files: changes.map(({ file }) => pathOf(file)),
    // Nobody is asked again about data that stays.
    ...(!staysFor(record) && data && { data }),
    secrets,
    ...(record &&
      canForget(context, record, data) && {
        forget: whatStays(context, record, secrets),
      }),
  };
}

/** Whether only data is left that the den can't delete, so that nothing else would end the entry. */
function canForget(
  { records }: Context,
  record: AppRecord,
  data: Removal["data"],
): boolean {
  const { has, stage, removal } = record;
  const isOnlyData =
    records.isLeft(record) ||
    (stage === "removing" && !has.includes("app") && !has.includes("files"));
  return (
    isOnlyData &&
    has.includes("data") &&
    (data?.keptBecause !== undefined || removal?.hasFailed === true)
  );
}

function whatStays(
  { den }: Context,
  { machineId, made }: AppRecord,
  secrets: number,
): string {
  const machine = den.state.read().machines.find(({ id }) => id === machineId);
  const passwords = secrets > 0 ? " Its passwords stay too." : "";
  return `The folder ${made!.data!.path} stays on ${machine?.name ?? "its machine"}.${passwords}`;
}

/** Ends an entry without touching anything. Resolves to a sentence about what stays behind. */
export async function forgetLeft(
  context: Context,
  id: string,
): Promise<string> {
  const { records } = context;
  refuseBusy(context, id);
  needRecord(context, id);
  const { data, secrets, record } = await findFacts(context, id);
  refuseBusy(context, id);
  if (!record || !canForget(context, record, data)) {
    throw new Problem(
      `${record?.title ?? "This app"} can't be forgotten, because it can still be removed here.`,
      409,
    );
  }
  if (records.get(id)?.since !== record.since) {
    throw new Problem(
      `${record.title} is being changed. Look at it again.`,
      409,
    );
  }
  records.together(() => {
    records.allow(id);
    for (const note of records.notes(id)) records.removeNote(note.id);
    records.remove(id);
  });
  return whatStays(context, record, secrets);
}

const staysFor = (record: AppRecord | undefined) =>
  record?.stage === "removing" && record.removal?.deleteData === false;

async function findChanges(
  installs: AppInstalls,
  git: UpdatesDriver,
  id: string,
  made: Made | undefined,
): Promise<GitChange[]> {
  const read = readOnce(git);
  const changes = await installs.planRemoval(id, read);
  if (!made || changes.some(({ file }) => file === made.composeFile)) {
    return changes;
  }
  // An app that never started may be unknown to the system that would start it.
  const own = await read(made.composeFile);
  return own?.text === made.compose
    ? [...changes, { file: own.file, seen: own.version }]
    : changes;
}

/** Undefined when there is no data, or none anymore. */
async function findDataFacts(
  context: Context,
  installs: AppInstalls,
  id: string,
  record: AppRecord | undefined,
): Promise<Removal["data"]> {
  if (!record?.made) {
    if (record) return undefined;
    // Only to tell people where to look, so the removal works without it too.
    const folders = await installs.foldersOf(id).then(
      (found) => found.folders.filter((path) => !isSystem(path)),
      () => [],
    );
    return {
      ...(folders.length > 0 && { folders }),
      bytes: findApp(context, id)?.dataBytes,
      keptBecause:
        "SnakeDen didn't install this app, so it doesn't know what else is in its folders.",
    };
  }
  const { made, machineId, has, removal } = record;
  if (!made.data || !has.includes("data")) return undefined;
  let bytes: number | undefined;
  try {
    bytes = await measure(context, installs, record);
    if (bytes === undefined) return undefined;
    await refuseOverlap(
      { state: context.den.state, records: context.records },
      installs,
      { machineId, path: made.data.path, id },
    );
  } catch (error) {
    if (error instanceof Problem && bytes !== undefined) {
      return { bytes, keptBecause: error.message };
    }
    if (!(error instanceof Problem)) throw error;
    // A deletion that was cut off has moved the folder away already.
    if (removal?.isDeleting) return undefined;
    return {
      keptBecause: `Nobody can tell now how much there is. ${error.message}`,
    };
  }
  if (!has.includes("app")) {
    const users = await installs.usersOf(machineId, made.data.path);
    if (users.length > 0) {
      return { bytes, keptBecause: usedBy(users) };
    }
  }
  return { bytes };
}

const usedBy = (users: string[]) =>
  `${users.join(", ")} ${users.length === 1 ? "uses" : "use"} the same folder.`;

/** Undefined when the data is gone. */
async function measure(
  { den }: Context,
  installs: AppInstalls,
  { machineId, made }: AppRecord,
): Promise<number | undefined> {
  const { path, place, apart } = made!.data!;
  try {
    const facts =
      place !== undefined && apart
        ? await needStorage(den, machineId).measureData(apart)
        : await installs.runFolderJob(machineId, crypto.randomUUID(), {
            kind: "measure",
            path,
          });
    return facts?.usedBytes;
  } catch (error) {
    if (error instanceof Problem && error.status === 404) return undefined;
    throw error;
  }
}

/**
 * What the storage system made for an app when the answer got lost. This only looks, because a removal
 * must not make anything.
 */
async function findApart(
  { den }: Context,
  { machineId, name, title, made }: AppRecord,
): Promise<AppData> {
  const { path, apart } = made!.data!;
  const found =
    apart ??
    (await needStorage(den, machineId).findData(name, [`${path}/data`]));
  if (found?.path === path) return found;
  throw new Problem(
    `SnakeDen can't tell whether ${path} is the data that it made for ${title}, so it wasn't deleted.`,
    409,
  );
}

function needStorage({ state }: Context["den"], machineId: string) {
  const storage = state.findStorage(machineId);
  if (storage) return storage;
  throw new Problem(
    "The storage system for its data isn't connected anymore.",
    409,
  );
}

export async function startRemoval(
  context: Context,
  id: string,
  seen: string,
  deleteData: boolean,
): Promise<Operation> {
  const { records } = context;
  refuseBusy(context, id);
  const facts = await findFacts(context, id);
  const { key, title, machineId, icon, changes, data } = facts;
  const [seenKey, seenSize = ""] = seen.split(".");
  const seenBytes = /^\d+$/.test(seenSize) ? Number(seenSize) : undefined;
  const isMore =
    deleteData &&
    data?.bytes !== undefined &&
    (seenBytes === undefined || hasGrown(data.bytes, seenBytes));
  if (deleteData && data?.keptBecause) {
    throw new Problem(
      `The data of ${title} can't be deleted. ${data.keptBecause}`,
      409,
    );
  }
  if (key !== seenKey || isMore) {
    throw new Problem(
      `Something about ${title} has changed since you looked. Look at it again before you remove it.`,
      409,
    );
  }
  if (!deleteData) {
    refuseBusy(context, id);
    await refuseHalfSwapped(context, { id, machineId, title });
  }
  // Nothing waits from here on, so what was looked at is still what the den has.
  refuseBusy(context, id);
  refuseDuringConfig(context);
  const record = records.get(id);
  if (record?.stage !== facts.record?.stage) {
    throw new Problem(`${title} is being changed. Look at it again.`, 409);
  }
  if (record && records.isLeft(record) && !deleteData) {
    throw new Problem(`Only the data of ${title} is left.`, 409);
  }
  const app = findApp(context, id);
  const images = app && runningImages(app);
  records.together(() => {
    // The app can't go back to an older version anymore.
    records.endNotes(id);
    records.save({
      id,
      machineId,
      name: id.slice(id.indexOf("/") + 1),
      title,
      icon,
      // Without an entry of its own, the den didn't make any of it.
      has: ["files", "app"],
      ...record,
      // The install stopped before it made any.
      ...(record?.made &&
        !record.made.data?.isMade &&
        !data && { has: record.has.filter((one) => one !== "data") }),
      since: new Date().toISOString(),
      stage: "removing",
      removal: {
        job: crypto.randomUUID(),
        ...record?.removal,
        deleteData,
        files: changes.map(({ file }) => file),
        bytes: deleteData ? (data?.bytes ?? 0) : undefined,
      },
      ...(record?.made && data?.bytes !== undefined
        ? { dataBytes: data.bytes }
        : {}),
      // Whoever installs the app on this data again needs a version that can read it.
      ...(images && { images }),
    });
  });
  return begin(context, id, title);
}

/** Data that stays must not be a mix of the old and the new files, as an undo can leave it for a while. */
async function refuseHalfSwapped(
  { records, den }: Context,
  app: { id: string; machineId: string; title: string },
): Promise<void> {
  const { installs } = needInstaller(den, app.machineId);
  for (const { id, data, undo, isOver } of records.notes(app.id)) {
    const isBack = undo?.phase === "restored" || undo?.phase === "committed";
    if (!undo?.isCopying || isBack || !data) continue;
    const mixed = new Problem(
      `The data of ${app.title} is only half back from before its update, so it can't be kept like this. ${
        isOver ? "Delete it too." : "Finish going back first."
      }`,
      409,
    );
    if (!installs.stopCopy) throw mixed;
    const result = await installs
      .stopCopy(app.machineId, undo.job, data.path)
      .catch((error: unknown) => {
        throw error instanceof Problem && error.status === 409 ? mixed : error;
      });
    const note = records.notes(app.id).find((one) => one.id === id);
    if (!note?.undo) continue;
    // That job has ended for good. If the removal is refused after this, going back needs another one.
    const { isCopying: _, isDown, ...rest } = note.undo;
    records.saveNote({
      ...note,
      undo:
        result === "replaced"
          ? { ...rest, phase: "restored" }
          : { ...rest, isDown, job: crypto.randomUUID() },
    });
  }
}

/** Goes on with a removal that stopped. Data that is still to be deleted has to be confirmed again. */
export async function continueRemoval(
  context: Context,
  id: string,
): Promise<Operation> {
  const { records } = context;
  refuseBusy(context, id);
  const { removal, title } = needRemoval(context, id);
  if (removal.deleteData) {
    const { data } = await findFacts(context, id);
    if (data) {
      throw new Problem(
        data.keptBecause ??
          `The data of ${title} is still there. Look at how much it is and confirm again.`,
        409,
      );
    }
    refuseBusy(context, id);
  }
  refuseDuringConfig(context);
  // Whoever goes on takes the files as they are now.
  const record = needRemoval(context, id);
  const { files: _, ...rest } = record.removal;
  records.save({ ...record, removal: rest });
  return begin(context, id, title);
}

function needRemoval(context: Context, id: string) {
  const record = needRecord(context, id);
  const { removal, stage, title } = record;
  if (stage !== "removing" || !removal) {
    throw new Problem(`${title} has no removal to go on with.`, 409);
  }
  return { ...record, removal };
}

function begin(context: Context, id: string, title: string): Operation {
  const { has } = needRecord(context, id);
  const isApp = has.includes("app") || has.includes("files");
  return startFor(
    context,
    { id, title },
    {
      title: isApp ? `Remove ${title}` : `Delete the data of ${title}`,
      action: "remove",
    },
    (progress) => remove(context, id, progress),
  );
}

async function remove(
  context: Context,
  id: string,
  progress: Progress,
): Promise<void> {
  const { records, den } = context;
  const { title, machineId, made, removal } = needRemoval(context, id);
  const { installs, git } = needInstaller(den, machineId);
  const has = (one: AppRecord["has"][number]) =>
    needRemoval(context, id).has.includes(one);
  const isGone = (one: AppRecord["has"][number]) => {
    const record = needRemoval(context, id);
    records.save({ ...record, has: record.has.filter((all) => all !== one) });
  };

  if (has("app")) {
    progress.step(`Stopping ${title}`);
    await installs.takeDown(id);
  }

  if (has("files")) {
    progress.step("Removing its files from Git");
    const changes = await findChanges(installs, git, id, made);
    const { files } = removal;
    const extra = changes.find(({ file }) => files && !files.includes(file));
    if (extra) {
      throw new Problem(
        `Git has another file for ${title} by now: ${pathOf(extra.file)}. Try again to remove it too.`,
        409,
      );
    }
    if (changes.length > 0) {
      await git.commit(changes, `Remove ${oneLine(title)}`);
    }
    // Kept in the list until the app is forgotten, so that nothing starts it from an old copy.
    if (!has("app")) isGone("files");
  }

  if (has("app")) {
    progress.step(`Removing ${title}`);
    await installs.forget(id);
    records.together(() => {
      isGone("app");
      isGone("files");
    });
  }

  if (made && removal.deleteData && has("data")) {
    progress.step("Deleting its data");
    try {
      await deleteData(context, installs, id);
    } catch (error) {
      const record = needRemoval(context, id);
      records.save({
        ...record,
        removal: { ...record.removal, hasFailed: true },
      });
      throw error;
    }
    isGone("data");
  }

  if (made && has("secrets") && !has("data")) {
    progress.step("Deleting its passwords");
    await installs.removeSecrets(Object.values(made.secrets), made.mark);
    isGone("secrets");
  }

  records.together(() => {
    records.allow(id);
    const { removal: _, ...record } = needRemoval(context, id);
    if (record.has.length > 0) {
      const since = new Date().toISOString();
      records.save({ ...record, stage: "kept", since });
      return;
    }
    records.remove(id);
    // The copies went with the data. Those of data that the den didn't make are still there.
    if (made) for (const note of records.notes(id)) records.removeNote(note.id);
  });
}

async function deleteData(
  context: Context,
  installs: AppInstalls,
  id: string,
): Promise<void> {
  const { records, den } = context;
  const record = needRemoval(context, id);
  const { machineId, title, made, removal } = record;
  const { mark, data } = made!;
  const { path, place } = data!;
  let bytes: number | undefined;
  // Nobody can measure what was deleted halfway.
  if (!removal.isDeleting) {
    bytes = await measure(context, installs, record);
    if (bytes !== undefined && hasGrown(bytes, removal.bytes ?? 0)) {
      throw new Problem(
        `${title} has clearly more data by now than you saw, so it wasn't deleted. Look at it again.`,
        409,
      );
    }
  }
  const users = await installs.usersOf(machineId, path);
  if (users.length > 0) {
    throw new Problem(
      `The data of ${title} wasn't deleted. ${usedBy(users)} Stop that first.`,
      409,
    );
  }
  await refuseOverlap({ state: den.state, records }, installs, {
    machineId,
    path,
    id,
  });
  if (place === undefined) {
    const { job } = removal;
    records.save({ ...record, removal: { ...removal, isDeleting: true } });
    await installs.runFolderJob(machineId, job, { kind: "delete", path, mark });
    return;
  }
  const storage = needStorage(den, machineId);
  // The first look found nothing, so nothing was ever made.
  if (bytes === undefined && !data!.apart) return;
  const apart = await findApart(context, record);
  const now = needRemoval(context, id);
  now.made!.data!.apart = apart;
  now.removal.isDeleting = true;
  records.save(now);
  // A copy that is still shown as a folder belongs to the data and keeps it from being deleted.
  for (const note of records.notes(id)) {
    if (!note.undo?.isOpen || !note.snapshot) continue;
    await storage.closeSnapshot(apart, note.snapshot);
    const { isOpen: _, ...undo } = note.undo;
    records.saveNote({ ...note, undo });
  }
  await storage.deleteData(apart, mark);
}
