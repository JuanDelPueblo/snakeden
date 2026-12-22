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
  startFor,
  startSteps,
} from "./context.ts";
import { imagesIn, versionWords, withOldImages } from "./images.ts";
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
  const note = records.offered(app);
  if (!note?.images || note.id !== seen) {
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
    (progress) => undo(context, app, note.id, otherChanges, progress),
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
  const { images, restoresData, data, snapshot } = read();
  const newImages = Object.fromEntries(
    Object.entries(images).map(([service, { to }]) => [service, to]),
  );

  if (isBefore("restored") && !read().undo?.isDown) {
    progress.step("Checking that it can go back");
    await check(context, app, read(), { installs, git, storage });
    const now = findApp(context, app.id);
    if (now) refuseOtherChanges(now, otherChanges);
    records.together(() => {
      records.block(app.id, newImages);
      const started: Undo = {
        saved: `snakeden-${Bun.randomUUIDv7()}`,
        job: crypto.randomUUID(),
        ...read().undo,
        phase: "blocked",
      };
      records.saveNote({ ...read(), undo: started });
    });
  }

  if (restoresData && isBefore("restored")) {
    if (!storage || !data || !snapshot) throw noCopy();
    progress.step(`Stopping ${app.name}`);
    change({ isDown: true });
    // Also when it was down before, because something else may have started it since.
    await installs.takeDown(app.id);

    if (isBefore("saved")) {
      progress.step("Keeping a copy of its data as it is now");
      await storage.takeSnapshot(data, read().undo!.saved);
      change({ phase: "saved" });
    }

    progress.step("Putting its data back");
    change({ isOpen: true });
    const from = await storage.openSnapshot(data, snapshot);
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
    change({ phase: "committed", commit });
  }

  const { commit } = read().undo!;
  await installs.add(
    { machineId: app.machineId, name: app.id.slice(app.id.indexOf("/") + 1) },
    (other) => git.hasCommit(commit!, other),
    startSteps(progress, app.name),
  );
  records.together(() => {
    for (const note of records.notes(app.id)) {
      if (!note.isOver) records.saveNote({ ...note, isOver: true });
    }
  });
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
        `${app.name} also keeps files in a place that Docker manages by now, so its data can't be put back.`,
        409,
      );
    }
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
