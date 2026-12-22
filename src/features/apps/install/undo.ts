import {
  type AppInstalls,
  type DataDriver,
  moreChanges,
  Problem,
  type Progress,
  type UpdatesDriver,
} from "../../../core/drivers.ts";
import { logError } from "../../../core/log.ts";
import type { App, Operation } from "../../../core/types.ts";
import {
  type Context,
  findApp,
  oneLine,
  refuseBusy,
  refuseDuringConfig,
  refuseNeeded,
  startFor,
  startSteps,
} from "./context.ts";
import { findOtherUsers, refuseOverlap } from "./folders.ts";
import {
  type ImageSteps,
  imagesIn,
  versionWords,
  withOldImages,
} from "./images.ts";
import { needInstaller } from "./plan.ts";
import type { UndoNote } from "./records.ts";
import { findData } from "./update.ts";

/** Takes the last update of an app back, or goes on with that. `seen` is the id of what the person saw. */
export function startUndo(
  context: Context,
  appId: string,
  seen: string,
  otherChanges: unknown,
): Operation {
  const { records } = context;
  refuseBusy(context, appId);
  refuseDuringConfig(context);
  const app = findApp(context, appId);
  if (!app) throw new Problem("This app doesn't exist anymore.", 404);
  if (records.get(appId)?.stage === "removing") {
    throw new Problem(`${app.name} is being removed. Finish that first.`, 409);
  }
  refuseNeeded(context, { id: appId, title: app.name });
  const note = records.offered(app);
  const offer = note && records.describeUndo(app, note);
  if (!note?.images || !offer || offer.id !== seen) {
    throw new Problem(
      `The last update of ${app.name} isn't the one you saw. Look at it and try again.`,
      409,
    );
  }
  refuseOtherChanges(app, otherChanges);
  const version = versionWords(note.images, "from");
  return startFor(
    context,
    { id: appId, title: app.name },
    { title: `Take ${app.name} back to ${version}`, action: "undo" },
    (progress) =>
      undo(context, app, note.id, offer.restoresData, otherChanges, progress),
  );
}

/** The start at the end takes everything that Git has, so the person has to know about it. */
function refuseOtherChanges(app: App, seen: unknown) {
  const others = app.settingsInGit?.otherChanges ?? app.otherChanges;
  if (others && others.id !== seen) throw moreChanges(app.name);
}

type Undo = NonNullable<UndoNote["undo"]>;
const phases: Undo["phase"][] = ["blocked", "saved", "restored", "committed"];

async function undo(
  context: Context,
  app: App,
  noteId: string,
  /** What the person was told. */
  restoresData: boolean,
  otherChanges: unknown,
  progress: Progress,
): Promise<void> {
  const { records, den } = context;
  const { installs, git } = needInstaller(den, app.machineId);
  const storage = den.state.findStorage(app.machineId);
  const read = () => {
    const note = records.notes(app.id).find(({ id }) => id === noteId);
    if (!note?.images) throw new Problem("This can't be taken back anymore.");
    return { ...note, images: note.images };
  };
  const isBefore = (phase: Undo["phase"]) => {
    const done = read().undo?.phase;
    return !done || phases.indexOf(done) < phases.indexOf(phase);
  };
  const change = (more: Partial<Undo>) => {
    const note = read();
    records.saveNote({ ...note, undo: { ...note.undo!, ...more } });
  };
  const { images, data, snapshot } = read();
  const newImages = Object.fromEntries(
    Object.entries(images).map(([service, { to }]) => [service, to]),
  );

  if (isBefore("restored") && !read().undo?.isDown) {
    progress.step("Checking that it can go back");
    await check(
      context,
      app,
      { ...read(), restoresData },
      {
        installs,
        git,
        storage,
      },
    );
    const now = findApp(context, app.id);
    if (now) {
      refuseOtherChanges(now, otherChanges);
      if (records.describeUndo(now, read()).restoresData !== restoresData) {
        throw new Problem(
          `${app.name} has changed in the meantime. Look at what going back would do now.`,
          409,
        );
      }
    }
    records.together(() => {
      const started: Undo = {
        job: crypto.randomUUID(),
        ...read().undo,
        phase: "blocked",
      };
      // Before the block, or the page would show the version as blocked for a moment.
      records.saveNote({ ...read(), restoresData, undo: started });
      records.block(app.id, newImages);
    });
  }

  if (restoresData && isBefore("restored")) {
    if (!storage || !data || !snapshot) throw noCopy();
    progress.step(`Stopping ${app.name}`);
    // In one go with the hold, because config that began during the check could start the app again.
    refuseDuringConfig(context);
    refuseNeeded(context, { id: app.id, title: app.name });
    change({ isDown: true });
    // Also when it was down before, because something else may have started it since.
    await installs.takeDown(app.id);

    progress.step("Keeping a copy of its data as it is now");
    // Each try takes one of its own. People may have used the app since the last one.
    const saved = `snakeden-${Bun.randomUUIDv7()}`;
    const note = read();
    records.saveNote({ ...note, snapshots: [...note.snapshots, saved] });
    await storage.takeSnapshot(data, saved);
    change({ phase: "saved" });

    progress.step("Putting its data back");
    change({ isOpen: true });
    const from = await storage.openSnapshot(data, snapshot);
    await refuseOverlap({ state: den.state, records }, installs, {
      machineId: app.machineId,
      path: data.path,
      id: app.id,
    });
    change({ isCopying: true });
    await installs.runFolderJob(app.machineId, read().undo!.job, {
      kind: "copy-back",
      path: data.path,
      from,
    });
    change({ phase: "restored", isDown: undefined });
  }
  if (read().undo?.isOpen && storage && data && snapshot) {
    try {
      await storage.closeSnapshot(data, snapshot);
      change({ isOpen: undefined });
    } catch (error) {
      // The app is down and its data is back, so this can wait. The next update tries again.
      logError(`Couldn't close the copy of the data of ${app.name}`, error);
    }
  }

  if (isBefore("committed")) {
    progress.step("Saving the old version to Git");
    const commit = await putBack(context, app, read(), git, newImages);
    // The app may look as if it still ran the new version for a while.
    den.state.sawInGit(
      app.id,
      Object.fromEntries(
        Object.entries(images).map(([service, { from }]) => [service, from]),
      ),
    );
    change({ phase: "committed", commit });
  }

  const { commit } = read().undo!;
  await installs.add(
    { machineId: app.machineId, name: app.id.slice(app.id.indexOf("/") + 1) },
    (other) => git.hasCommit(commit!, other),
    startSteps(progress, app.name),
  );
  records.together(() => records.endNotes(app.id));
}

/**
 * Gives up going back, wherever that has come to, and lifts the hold. Resolves to a sentence about the
 * state that the app is in then.
 */
export async function stopUndo(
  context: Context,
  appId: string,
  seen: string,
): Promise<string> {
  const { records, den } = context;
  refuseBusy(context, appId);
  const app = findApp(context, appId);
  if (!app) throw new Problem("This app doesn't exist anymore.", 404);
  const note = records
    .notes(appId)
    .find(({ id, undo: begun, isOver }) => id === seen && begun && !isOver);
  if (!note?.undo || !note.images) {
    throw new Problem(`${app.name} isn't going back to an older version.`, 409);
  }
  const { images, data, snapshot, undo: begun } = note;
  let text = "";
  const { id } = startFor(
    context,
    { id: appId, title: app.name },
    { title: `Stop taking ${app.name} back`, action: "stop-undo" },
    async (progress) => {
      const { installs } = needInstaller(den, app.machineId);
      const storage = den.state.findStorage(app.machineId);
      progress.step("Looking at how far it has come");
      let isReplaced = ["restored", "committed"].includes(begun.phase);
      if (begun.isCopying && !isReplaced && data) {
        if (!installs.stopCopy) {
          throw new Problem(
            `SnakeDen can't tell how much of the data of ${app.name} is back already. Continue going back.`,
            409,
          );
        }
        const result = await installs.stopCopy(
          app.machineId,
          begun.job,
          data.path,
        );
        isReplaced = result === "replaced";
      }
      let isOpen = begun.isOpen;
      if (isOpen && storage && data && snapshot) {
        try {
          await storage.closeSnapshot(data, snapshot);
          isOpen = undefined;
        } catch (error) {
          // It only takes space. The next update or the deletion of the data tries again.
          logError(`Couldn't close the copy of the data of ${app.name}`, error);
        }
      }
      const version = await findVersionInGit(context, app, images);
      records.together(() => {
        records.endNotes(appId);
        const now = records.notes(appId).find((one) => one.id === seen)!;
        records.saveNote({
          ...now,
          undo: { ...begun, isOpen, isCopying: undefined },
        });
        // Whoever stays on the new version has to be able to start it.
        if (version !== "from") {
          records.allow(
            appId,
            Object.fromEntries(
              Object.entries(images).map(([service, { to }]) => [service, to]),
            ),
          );
        }
      });
      text = describeStopped(app, images, {
        isDown: begun.isDown === true || begun.phase === "restored",
        isReplaced,
        version,
      });
    },
  );
  for (;;) {
    const operation = den.state.read().operations.find((one) => one.id === id);
    if (operation?.status === "succeeded") return text;
    if (operation && operation.status !== "running") {
      throw new Problem(operation.problem ?? "This didn't work.", 409);
    }
    await Bun.sleep(5);
  }
}

/** Which side of an update Git has now. Undefined when nobody can tell. */
async function findVersionInGit(
  context: Context,
  app: App,
  images: ImageSteps,
): Promise<"from" | "to" | undefined> {
  const files = await readFiles(context, app).catch(() => []);
  const inGit = imagesIn(files.map(({ text }) => text));
  return (["from", "to"] as const).find((side) =>
    Object.entries(images).every(
      ([service, step]) => inGit[service] === step[side],
    ),
  );
}

function describeStopped(
  { name }: App,
  images: ImageSteps,
  now: { isDown: boolean; isReplaced: boolean; version?: "from" | "to" },
): string {
  const data = now.isReplaced
    ? `The data of ${name} is from before the update. A copy of the newer data is kept until the next update.`
    : `The data of ${name} wasn't changed.`;
  const version = now.version
    ? `Git has version ${versionWords(images, now.version)}.`
    : "SnakeDen can't tell which version Git has now.";
  const isMixed = now.isReplaced && now.version !== "from";
  return [
    data,
    version,
    isMixed && "A newer version may change this older data when it starts.",
    now.isDown && `${name} may be stopped. Start it when you want to use it.`,
  ]
    .filter(Boolean)
    .join(" ");
}

const noCopy = () =>
  new Problem(
    "The copy of its data from before the update isn't there anymore, so the update can't be taken back.",
    409,
  );

/** Everything that could go wrong later and can be known now. It changes nothing. */
async function check(
  context: Context,
  app: App,
  note: UndoNote & { images: NonNullable<UndoNote["images"]> },
  systems: { installs: AppInstalls; git: UpdatesDriver; storage?: DataDriver },
): Promise<void> {
  const { installs, git, storage } = systems;
  const files = await readFiles(context, app);
  // Without images to take back, this only makes sure that no merge has an unknown end.
  await git.withdraw(
    files.map(({ file }) => file),
    {},
  );
  const inGit = imagesIn(files.map(({ text }) => text));
  const isSame = Object.entries(note.images).every(
    ([service, { from, to }]) =>
      inGit[service] === to ||
      // A try before this one can have made the commit without learning about it.
      (note.undo && inGit[service] === from),
  );
  if (!isSame) {
    context.records.saveNote({ ...note, isOver: true });
    throw new Problem(
      `Git has another version of ${app.name} by now, so this update can't be taken back anymore.`,
      409,
    );
  }
  withOldImages(files, note.images);

  if (note.restoresData) {
    const { data, snapshot, bytes = 0 } = note;
    if (!storage || !data || !snapshot) throw noCopy();
    const now = await findData(installs, storage, app.id);
    if (now.data?.stamp !== data.stamp || now.data.id !== data.id) {
      throw new Problem(
        `The data of ${app.name} isn't in the same place as before the update, so it can't be put back.`,
        409,
      );
    }
    if (now.managed.length > 0) {
      throw new Problem(
        `${app.name} now also keeps files in a place that Docker manages, so its data can't be put back.`,
        409,
      );
    }
    const users = await findOtherUsers(installs, app, data.path);
    if (users.length > 0) {
      throw new Problem(
        `${users.join(", ")} ${users.length === 1 ? "uses" : "use"} the folder with the data of ${app.name} too, so it can't be put back.`,
        409,
      );
    }
    await refuseOverlap(
      { state: context.den.state, records: context.records },
      installs,
      { machineId: app.machineId, path: data.path, id: app.id },
    );
    if (!(await storage.hasSnapshot(data, snapshot))) throw noCopy();
    const facts = await storage.measureData(data);
    if (!facts || facts.freeBytes < bytes) {
      throw new Problem(
        "There isn't enough free space for a second copy of its data. Free some up and try again.",
        409,
      );
    }
  }
  await installs.fetchImages(
    app.machineId,
    Object.values(note.images).map(({ from }) => from),
  );
}

async function readFiles({ den }: Context, app: App) {
  const git = den.state.findFiles(app);
  if (!git || git.files.some(({ others }) => others.length > 0)) {
    throw new Problem(
      `The files of ${app.name} can't be changed here, so the update can't be taken back.`,
      409,
    );
  }
  return git.driver.readFiles(git.files.map(({ file }) => file));
}

const mostTries = 3;

/** Resolves to a commit with the old images. */
async function putBack(
  context: Context,
  app: App,
  { images }: UndoNote & { images: NonNullable<UndoNote["images"]> },
  git: UpdatesDriver,
  newImages: Record<string, string>,
): Promise<string> {
  for (let tries = 1; ; tries++) {
    const changes = withOldImages(await readFiles(context, app), images);
    const commit = await git.commit(
      changes,
      oneLine(`Take ${app.name} back to ${versionWords(images, "from")}`),
    );
    try {
      await git.withdraw(
        changes.map(({ file }) => file),
        newImages,
      );
      return commit;
    } catch (error) {
      // A merge that came only now has put the new version back into Git.
      const isLate = error instanceof Problem && error.status === 409;
      if (!isLate || tries === mostTries) throw error;
    }
  }
}
