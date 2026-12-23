import {
  type AppData,
  type AppInstalls,
  type DataDriver,
  Problem,
  type Progress,
  type ProposedUpdate,
} from "../../../core/drivers.ts";
import { logError } from "../../../core/log.ts";
import { type LiveState, sameImage } from "../../../core/state.ts";
import type { App } from "../../../core/types.ts";
import type { Context } from "./context.ts";
import { type ImageSteps, imagesIn } from "./images.ts";
import { isBelow } from "./folders.ts";
import { compareImages, type UndoNote } from "./records.ts";

/** What the den does around an update, so that it can be taken back. */
export type Tracked = {
  /** Right before the update can't be called back anymore. When it fails, the update must not happen. */
  before: (progress: Progress) => Promise<void>;
  /** Git has the new version. */
  accepted: () => void;
  /** The app runs it, healthy or not, so its data may have changed for it. */
  arrived: () => void;
  /** The app runs it and is healthy. */
  worked: () => Promise<void>;
};

/**
 * Undefined when nothing has to be remembered. An update without `version` installs what Git has, and so
 * does a start of an app without containers, which only counts when that is something else than before.
 */
export function trackUpdate(
  context: Context,
  app: App,
  version?: ProposedUpdate,
  isStart = false,
): Tracked | undefined {
  const { records, den } = context;
  const { state } = den;
  const installer = state.findInstaller(app.machineId);
  if (!installer || version?.settings) return undefined;
  const { installs } = installer;
  const storage = state.findStorage(app.machineId);
  if (!version && !storage) return undefined;
  let id = "";
  const change = (more: Partial<UndoNote>) => {
    const note = records.notes(app.id).find((one) => one.id === id);
    if (note) records.saveNote({ ...note, ...more });
    return note;
  };

  /** The app has it already, so a full disk can't make this a failed update anymore. */
  const changeLate = (more: Partial<UndoNote>) => {
    try {
      return change(more);
    } catch (error) {
      logError(`Couldn't note the update of ${app.name}`, error);
      return undefined;
    }
  };

  return {
    async before(progress) {
      // Nothing runs that could tell what has written the data.
      const last = isStart ? records.get(app.id)?.images : undefined;
      const hasNews = app.settingsInGit?.otherChanges !== undefined;
      if (isStart && !last && !hasNews) return;
      let found = isStart
        ? // Komodo can start it from its own copy while Git is away.
          await findImages(state, app, version, last ?? {}).catch(
            (): Found => ({ inGit: {} }),
          )
        : undefined;
      if (found && !found.images && !hasNews) return;
      const place = storage
        ? await findData(installs, storage, app.id)
        : undefined;
      if (storage && !place?.data) refuseWithoutStorage(context, app, storage);
      // Nothing can be kept, so this update is none of the den's business. Git may even be away.
      if (!version && !place?.data) return;
      found ??= await findImages(state, app, version);
      const now = findNow(state, app);
      const [newest] = records.notes(app.id);
      // An update of the den itself ends before anyone can say that it worked.
      const hasWorked =
        !isStart &&
        newest?.isInGit &&
        !newest.worked &&
        now.state === "running" &&
        now.services.every(({ name, image }) => {
          const step = newest.images?.[name];
          return !step || sameImage(image, step.to);
        });
      if (hasWorked) await cleanUp(context, app, newest);
      const same = records
        .notes(app.id)
        .find(
          (note) =>
            !note.isOver &&
            !note.worked &&
            !note.undo &&
            isSameGoal(note, found, version),
        );
      const note: UndoNote = same ?? {
        id: Bun.randomUUIDv7(),
        appId: app.id,
        at: new Date().toISOString(),
        updateId: version?.id,
        images: found.images,
        restoresData: false,
        leaves: [],
        snapshots: [],
        // An update without a version of its own takes what is in Git already.
        ...(!version && { isInGit: true as const }),
      };
      id = note.id;

      // With a part that runs the new version already, the first copy is the one that fits the old one.
      const isUsed =
        !same || !note.snapshot || compareImages(now, note) === "old";
      if (!storage || !place?.data || !isUsed) {
        records.saveNote(note);
        return;
      }
      progress.step("Keeping a copy of its data");
      const { data, managed, leaves } = place;
      const at = new Date().toISOString();
      const snapshot = `snakeden-${Bun.randomUUIDv7()}`;
      // The names of all copies are kept, or nobody would ever delete them.
      records.saveNote({ ...note, snapshots: [...note.snapshots, snapshot] });
      const facts = await storage.measureData(data);
      await storage.takeSnapshot(data, snapshot);
      records.tookCopy(app.machineId);
      change({
        at,
        data,
        leaves,
        snapshot,
        bytes: facts?.usedBytes,
        restoresData: managed.length === 0,
      });
    },

    accepted: () => void changeLate({ isInGit: true }),

    arrived: () => void changeLate({ isInGit: true, hasRun: true }),

    async worked() {
      const note = changeLate({ isInGit: true, worked: true });
      if (note) await cleanUp(context, app, note);
    },
  };
}

/**
 * A storage system that hasn't answered since the den started can't say whether copies are allowed there.
 * Where the den has taken one before, they are.
 */
function refuseWithoutStorage(
  { records, den }: Context,
  app: App,
  storage: DataDriver,
): void {
  const { connections, machines } = den.state.read();
  const connection = connections.find(({ id }) => id === storage.id);
  if (connection?.answeredAt || !records.hasTakenCopy(app.machineId)) return;
  const machine = machines.find(({ id }) => id === app.machineId);
  throw new Problem(
    `No copy of the data of ${app.name} can be made, because the storage of ${machine?.name ?? "its machine"} doesn't answer. Try again when it does.`,
    503,
  );
}

/** The app as it runs right now. The one from the start of the request may be older. */
const findNow = (state: LiveState, app: App): App =>
  state.read().apps.find(({ id }) => id === app.id) ?? app;

function isSameGoal(
  note: UndoNote,
  { images = {}, inGit }: Found,
  version: ProposedUpdate | undefined,
): boolean {
  if (!note.images) return !!version && note.updateId === version.id;
  const goal = Object.fromEntries(
    Object.entries(note.images).map(([service, { to }]) => [service, to]),
  );
  if (version) return Bun.deepEquals(goal, version.images);
  // Without a version it installs what Git has, and some parts may run that already.
  return (
    Object.entries(goal).every(([service, to]) => inGit[service] === to) &&
    Object.keys(images).every((service) => service in goal)
  );
}

type Found = {
  /** Undefined when nobody can tell what ran before, or when no version changes. */
  images?: ImageSteps;
  inGit: Record<string, string>;
};

async function findImages(
  state: LiveState,
  app: App,
  version: ProposedUpdate | undefined,
  running: Record<string, string> = Object.fromEntries(
    findNow(state, app).services.map(({ name, image }) => [name, image]),
  ),
): Promise<Found> {
  const git = state.findFiles(app);
  if (!git) return { inGit: {} };
  const files = await git.driver.readFiles(git.files.map(({ file }) => file));
  const inGit = imagesIn(files.map(({ text }) => text));
  const steps: ImageSteps = {};
  for (const [service, to] of Object.entries(version?.images ?? inGit)) {
    // Git may have the new one already, and then only the app itself tells what was there before.
    const from =
      version && inGit[service] !== to ? inGit[service] : running[service];
    const isStep =
      from &&
      !(from + to).includes("$") &&
      !(version ? from === to : sameImage(from, to));
    if (isStep) steps[service] = { from, to };
    // Going back halfway would leave parts that don't fit together.
    else if (version) return { inGit };
  }
  return Object.keys(steps).length > 0 ? { images: steps, inGit } : { inGit };
}

/** Sockets and places of the system aren't files that belong to anyone. */
export const isSystem = (path: string): boolean =>
  /\.sock$|^\/(dev|etc|proc|run|sys|var\/run)(\/|$)/.test(path);

/** The data of an app that is kept apart, and what it writes to besides that. */
export async function findData(
  installs: AppInstalls,
  storage: DataDriver,
  appId: string,
): Promise<{ data?: AppData; managed: string[]; leaves: string[] }> {
  const { folders, managed } = await installs.foldersOf(appId);
  const name = appId.slice(appId.indexOf("/") + 1);
  const data = await storage.findData(name, folders);
  return {
    data,
    managed,
    leaves: folders.filter(
      (path) => !isSystem(path) && !(data && isBelow(path, data.path)),
    ),
  };
}

/** Deletes the den's own copies from before the last update. That update worked, so a failure here waits. */
async function cleanUp(
  { records, den }: Context,
  app: App,
  last: UndoNote,
): Promise<void> {
  const storage = den.state.findStorage(app.machineId);
  const notes = records.notes(app.id);
  for (const note of notes) {
    if (note.id !== last.id) records.saveNote({ ...note, isOver: true });
  }
  for (const { id } of notes) {
    const note = records.notes(app.id).find((one) => one.id === id)!;
    const isLast = id === last.id;
    const old = note.snapshots.filter(
      (name) => !isLast || name !== note.snapshot,
    );
    try {
      // The first copy of an update that was tried again has no data with it when it failed.
      const data =
        note.data ?? last.data ?? notes.find((one) => one.data)?.data;
      if (old.length > 0 && storage && data) {
        if (note.undo?.isOpen && note.snapshot) {
          await storage.closeSnapshot(data, note.snapshot);
        }
        for (const name of old) await storage.deleteSnapshot(data, name);
      }
    } catch (error) {
      logError(`Couldn't delete an old copy of the data of ${app.name}`, error);
      continue;
    }
    if (!isLast) records.removeNote(id);
    else if (old.length > 0) {
      records.saveNote({
        ...note,
        snapshots: note.snapshot ? [note.snapshot] : [],
      });
    }
  }
}

/** Throws when these images would bring back a version from which the person went back. */
export function refuseBlocked(
  state: LiveState,
  app: App,
  images: Record<string, string>,
): void {
  if (state.blockedIn(app.id, images).length === 0) return;
  if (state.isGoingBack(app.id)) {
    throw new Problem(
      `${app.name} is going back to an older version. Finish that first.`,
      409,
    );
  }
  throw new Problem(
    `This would install a version of ${app.name} that you went back from. ${
      state.offersToAllow(app, images)
        ? "Allow that version on the page of the app first, or choose another one."
        : "Choose another one."
    }`,
    409,
  );
}

/** The same for what Git has now, because every start takes all of it. */
export async function refuseBlockedInGit(
  state: LiveState,
  app: App,
  images: Record<string, string> = {},
): Promise<void> {
  if (!state.hasBlocked(app.id)) return;
  const git = state.findFiles(app);
  const files = await git?.driver.readFiles(git.files.map(({ file }) => file));
  const inGit = imagesIn((files ?? []).map(({ text }) => text));
  state.sawInGit(app.id, inGit);
  refuseBlocked(state, app, { ...inGit, ...images });
}
