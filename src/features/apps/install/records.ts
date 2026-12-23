import type { Database } from "bun:sqlite";
import { changeForGood } from "../../../core/database.ts";
import type { AppData } from "../../../core/drivers.ts";
import { logError } from "../../../core/log.ts";
import { type LiveState, sameImage } from "../../../core/state.ts";
import type { App, AppUndo, Install } from "../../../core/types.ts";
import { catalog } from "./catalog.ts";
import { type ImageSteps, versionWords } from "./images.ts";

/** What the den made for an app, or what it is removing. It never holds the value of a password. */
export type AppRecord = {
  id: string;
  machineId: string;
  /** Its name in Git and in the names of its folders. */
  name: string;
  /** For people. */
  title: string;
  icon?: string;
  /** ISO date */
  since: string;
  stage: "installing" | "installed" | "removing" | "kept";
  /** What was begun, so it may exist. Written before the first try to make it. */
  has: Install["has"];
  /** Missing for an app that the den didn't install and only removes. */
  made?: Made;
  removal?: RemovalRecord;
  /** What its parts ran last, by service. Data that stays was written by these. */
  images?: Record<string, string>;
  /** When it was last measured. */
  dataBytes?: number;
  /** Someone has done what its template says to do first. It counts as long as the data is there. */
  firstStepIsDone?: true;
};

export type Made = {
  /** A random id. Nothing that doesn't carry it is ever used or deleted. */
  mark: string;
  /** The id of the template that it comes from. */
  template?: string;
  compose: string;
  composeFile: string;
  /** The names of the stored passwords, by the names that the Compose file uses for them. */
  secrets: Record<string, string>;
  /** Those that the den makes up, by the same names. */
  random: { name: string; length: number }[];
  /** Those that a person has to type. `id` is that of the question. */
  chosen: { id: string; label: string; name: string }[];
  /** All of them are stored. */
  hasSecrets?: true;
  data?: {
    /** Where a storage system keeps it apart. Without one it is a plain folder. */
    place?: string;
    path: string;
    folders: string[];
    owner?: string;
    /** Known once it was made there. */
    apart?: AppData;
    /** The folders in it exist, so the app may have started and written something. */
    isMade?: true;
    /** Names the job that makes the folders, so that a second try finds it. */
    job: string;
  };
  /** The app was started from its files once, so the one with its name is this one. */
  hasStarted?: true;
  /** The commit that has its files. */
  commit?: string;
  url?: string;
};

export type RemovalRecord = {
  deleteData: boolean;
  /** The files in Git that the person saw. */
  files?: string[];
  /** How much data the person saw. */
  bytes?: number;
  job: string;
  /** The deletion was begun, so nobody can say how much there was. */
  isDeleting?: true;
  /** The data was refused to be deleted at least once. */
  hasFailed?: true;
  /** The path of a file with the app's passwords that is still on the machine. */
  leftover?: string;
};

/** One update that the den made, with what is needed to take it back. */
export type UndoNote = {
  id: string;
  appId: string;
  /** When the data was as it comes back, as an ISO date. */
  at: string;
  /** The id of the version that was accepted for it. */
  updateId?: string;
  /** Missing when nobody could tell, or when no version changed. */
  images?: ImageSteps;
  data?: AppData;
  restoresData: boolean;
  leaves: string[];
  /** Every copy that the den took for it. The name is written before the copy is made. */
  snapshots: string[];
  /** The one from right before the update. */
  snapshot?: string;
  /** How much data there was then. */
  bytes?: number;
  /** Git has the new version for sure. */
  isInGit?: true;
  /** A part of the app ran the new version, healthy or not, so the data may have changed for it. */
  hasRun?: true;
  /** The app ran the new version and was healthy. */
  worked?: true;
  /** It can't be taken back anymore. Its copies may still be there. */
  isOver?: true;
  undo?: {
    /** The last step that is done. */
    phase: "blocked" | "saved" | "restored" | "committed";
    /** From here until the data is back, nothing may start the app. */
    isDown?: true;
    job: string;
    /** The job that puts the data back was begun, so it may have replaced the files. */
    isCopying?: true;
    /** The copy is shown as a folder that has to be closed again. */
    isOpen?: true;
    commit?: string;
  };
};

type Row = { content: string };

/** The tables with what the den made for its apps. Every change also reaches the live state. */
export class Records {
  /** The apps that an operation works on now. */
  private readonly working = new Set<string>();
  private published = "";
  private canJot = true;

  constructor(
    private readonly database: Database,
    private readonly state: LiveState,
  ) {
    this.publish();
  }

  /** Follows the live state, because what other systems do can end the offer to go back. */
  follow(signal: AbortSignal): void {
    const stop = this.state.subscribe((json) => {
      if (json.includes('"apps":')) this.publish();
    });
    signal.addEventListener("abort", stop);
  }

  get(id: string): AppRecord | undefined {
    const row = this.database
      .query<Row, [string]>("SELECT content FROM app_records WHERE app_id = ?")
      .get(id);
    return row ? (JSON.parse(row.content) as AppRecord) : undefined;
  }

  all(): AppRecord[] {
    return this.database
      .query<Row, []>("SELECT content FROM app_records ORDER BY app_id")
      .all()
      .map(({ content }) => JSON.parse(content) as AppRecord);
  }

  save(record: AppRecord): void {
    this.change(
      "INSERT OR REPLACE INTO app_records (app_id, content) VALUES (?, ?)",
      record.id,
      JSON.stringify(record),
    );
    this.publish();
  }

  remove(id: string): void {
    this.change("DELETE FROM app_records WHERE app_id = ?", id);
    this.publish();
  }

  /** What is noted here has to be there before another system does anything about it. */
  private change(sql: string, ...values: string[]): void {
    changeForGood(this.database, () => this.database.query(sql).run(...values));
  }

  /** All or none of these changes. */
  together(change: () => void): void {
    changeForGood(this.database, () => this.database.transaction(change)());
  }

  /** Newest first. */
  notes(appId: string): UndoNote[] {
    return this.database
      .query<Row, [string]>(
        "SELECT content FROM app_undo WHERE app_id = ? ORDER BY id DESC",
      )
      .all(appId)
      .map(({ content }) => JSON.parse(content) as UndoNote);
  }

  saveNote(note: UndoNote): void {
    this.change(
      "INSERT OR REPLACE INTO app_undo (id, app_id, content) VALUES (?, ?, ?)",
      note.id,
      note.appId,
      JSON.stringify(note),
    );
    this.publish();
  }

  removeNote(id: string): void {
    this.change("DELETE FROM app_undo WHERE id = ?", id);
    this.publish();
  }

  block(appId: string, images: Record<string, string>): void {
    for (const [service, image] of Object.entries(images)) {
      this.change(
        "INSERT OR IGNORE INTO blocked_versions (app_id, service, image) VALUES (?, ?, ?)",
        appId,
        service,
        image,
      );
    }
    this.publish();
  }

  /** Allows these images again. Without any, everything that is blocked for the app. */
  allow(appId: string, images?: Record<string, string>): void {
    for (const { service, image } of this.blocked().get(appId) ?? []) {
      if (images && !sameImage(images[service] ?? "", image)) continue;
      this.database
        .query(
          "DELETE FROM blocked_versions WHERE app_id = ? AND service = ? AND image = ?",
        )
        .run(appId, service, image);
    }
    this.publish();
  }

  /** Ends every offer to go back to an older version of this app. */
  endNotes(appId: string): void {
    for (const note of this.notes(appId)) {
      if (!note.isOver) this.saveNote({ ...note, isOver: true });
    }
  }

  /** The storage of this machine has let the den take a copy, so it has the rights for that. */
  tookCopy(machineId: string): void {
    this.database
      .query(
        "INSERT OR REPLACE INTO preferences (key, value) VALUES (?, 'yes')",
      )
      .run(`copies ${machineId}`);
  }

  hasTakenCopy(machineId: string): boolean {
    return (
      this.database
        .query("SELECT value FROM preferences WHERE key = ?")
        .get(`copies ${machineId}`) !== null
    );
  }

  /** Only its data and passwords are left, because the app was removed here or somewhere else. */
  isLeft({ id, stage, since }: AppRecord): boolean {
    if (stage === "kept") return true;
    // A new app takes a moment to show up.
    const isNew = Date.now() - Date.parse(since) < 10 * 60_000;
    if (stage !== "installed" || isNew || this.working.has(id)) return false;
    return this.isGone(id);
  }

  /** Marks the app as being worked on while `work` runs. */
  async during(id: string, work: () => Promise<void>): Promise<void> {
    this.working.add(id);
    this.publish();
    try {
      await work();
    } finally {
      this.working.delete(id);
      this.publish();
    }
  }

  /** The update of an app that can be taken back now, or whose undo has begun. */
  offered(app: App): UndoNote | undefined {
    for (const note of this.notes(app.id)) {
      if (note.isOver) return undefined;
      if (note.undo?.isDown) return note;
      const runs = compareImages(app, note);
      const wasAccepted = app.updates?.some(
        ({ id, accepted }) => accepted && id === note.updateId,
      );
      // The version never got into Git, so the update before it still counts.
      if (!note.isInGit && !wasAccepted && runs !== "new") continue;
      if (runs === "other" || !note.images) return undefined;
      const undeployed = this.state.undeployedImages(app.id);
      const isReplaced = Object.entries(note.images).some(
        ([service, { from, to }]) => {
          const image = undeployed[service];
          return image !== undefined && image !== to && image !== from;
        },
      );
      return isReplaced || this.state.isNeeded(app.id) ? undefined : note;
    }
    return undefined;
  }

  private blocked(): Map<string, { service: string; image: string }[]> {
    const rows = this.database
      .query<{ app_id: string; service: string; image: string }, []>(
        "SELECT app_id, service, image FROM blocked_versions",
      )
      .all();
    return Map.groupBy(rows, ({ app_id }) => app_id);
  }

  private publish(): void {
    const records = this.all();
    const undo = new Map<string, AppUndo>();
    const held = new Map<string, string>();
    const goingBack = new Set<string>();
    for (const app of this.state.read().apps) {
      this.jot(() => this.watch(app));
      const note = this.offered(app);
      if (note?.images) undo.set(app.id, this.describeUndo(app, note));
      if (note?.undo) goingBack.add(app.id);
    }
    for (const { content } of this.database
      .query<Row, []>("SELECT content FROM app_undo")
      .all()) {
      const note = JSON.parse(content) as UndoNote;
      const { appId, isOver, undo: started } = note;
      if (isOver || !started?.isDown) continue;
      if (!this.working.has(appId) && this.isGone(appId)) {
        this.jot(() => this.write({ ...note, isOver: true }));
        continue;
      }
      goingBack.add(appId);
      held.set(
        appId,
        "This app is going back to an older version. Finish or stop that first.",
      );
    }
    for (const { id, title, stage, has } of records) {
      const isThere = has.includes("app") || has.includes("files");
      if (stage === "removing" && isThere) {
        held.set(id, `${title} is being removed. Finish that first.`);
      }
    }
    const next = {
      installs: records.flatMap((record) => this.describeInstall(record)),
      undo,
      blocked: this.blocked(),
      dataBytes: new Map(
        records.flatMap(({ id, dataBytes }) =>
          dataBytes === undefined ? [] : [[id, dataBytes] as const],
        ),
      ),
      held,
      goingBack,
      firstSteps: new Map(
        records.flatMap((record) => {
          const step = firstStepOf(record);
          return step ? [[record.id, step] as const] : [];
        }),
      ),
    };
    const json = JSON.stringify([
      next.installs,
      [...goingBack],
      ...[
        next.undo,
        next.blocked,
        next.dataBytes,
        next.held,
        next.firstSteps,
      ].map((map) => [...map]),
    ]);
    if (json === this.published) return;
    this.published = json;
    this.state.setRecords(next);
  }

  /**
   * For what the den notes by itself. On a full disk it can wait for the next news, and nothing that
   * somebody has asked for may fail because of it.
   */
  private jot(note: () => void): void {
    try {
      note();
      this.canJot = true;
    } catch (error) {
      if (this.canJot) logError("Couldn't note what an app runs", error);
      this.canJot = false;
    }
  }

  /** Without publishing it. */
  private write(note: UndoNote): void {
    this.database
      .query("UPDATE app_undo SET content = ? WHERE id = ?")
      .run(JSON.stringify(note), note.id);
  }

  /** Notes what an app runs now, whoever started it. */
  private watch(app: App): void {
    const record = this.get(app.id);
    const images = runningImages(app);
    if (
      record?.made &&
      !this.isForeign(record, app) &&
      images &&
      ["installing", "installed"].includes(record.stage) &&
      !Bun.deepEquals(images, record.images)
    ) {
      this.database
        .query("UPDATE app_records SET content = ? WHERE app_id = ?")
        .run(JSON.stringify({ ...record, images }), app.id);
    }
    for (const note of this.notes(app.id)) {
      if (note.isOver || note.undo?.isDown) continue;
      const runs = compareImages(app, note);
      if (runs === "new" && !note.hasRun) this.write({ ...note, hasRun: true });
      // An update that somebody made elsewhere ends every offer for good. One that never got into Git
      // says nothing about what runs now.
      if (runs === "other" && note.isInGit && !this.working.has(app.id)) {
        this.write({ ...note, isOver: true });
      }
    }
  }

  /**
   * Whether an app only has the name of an install that never got to its start. Somebody else made it then,
   * so nothing about the install may touch it.
   */
  isForeign({ made, stage }: AppRecord, app: App): boolean {
    if (!made || made.hasStarted || stage === "installed") return false;
    const files = this.state.filesBehind(app.id);
    return !files.includes(made.composeFile);
  }

  private isGone(appId: string): boolean {
    try {
      return this.state.find("apps", appId) === undefined;
    } catch {
      // The system that would know hasn't answered yet.
      return false;
    }
  }

  /** What going back would do now. Its id is another one as soon as it does something else. */
  describeUndo(app: App, note: UndoNote): AppUndo {
    const { id, at, images = {}, leaves, undo } = note;
    const restoresData = note.restoresData && !neverRan(app, note);
    const isLess = restoresData !== note.restoresData;
    return {
      id: isLess ? `${id} version` : id,
      version: versionWords(images, "from"),
      from: versionWords(images, "to"),
      at,
      restoresData,
      ...(restoresData && leaves.length > 0 && { leaves }),
      ...(undo && !this.working.has(note.appId) && { unfinished: true }),
    };
  }

  private describeInstall(record: AppRecord): Install[] {
    const { id, machineId, title, icon, stage, has, made, since } = record;
    const isLeft = this.isLeft(record);
    if (stage === "installed" && !isLeft) return [];
    const isBusy = this.working.has(id);
    const needs =
      stage === "installing" && made && !made.hasSecrets
        ? made.chosen.map(({ id: question, label }) => ({
            id: question,
            label,
          }))
        : [];
    return [
      {
        id,
        machineId,
        name: title,
        icon,
        state: isLeft
          ? "kept"
          : stage === "removing"
            ? stage
            : isBusy
              ? "installing"
              : "unfinished",
        ...(made?.template && { template: made.template }),
        ...(needs.length > 0 && { needs }),
        has,
        dataBytes: record.dataBytes,
        since,
      },
    ];
  }
}

/** Also for an app that never became healthy, because people may reach it all the same. */
function firstStepOf({
  stage,
  made,
  firstStepIsDone,
}: AppRecord): Pick<App, "firstStep" | "firstStepIsImportant"> | undefined {
  if (firstStepIsDone || stage === "removing" || stage === "kept") {
    return undefined;
  }
  const template = catalog.find(({ id }) => id === made?.template);
  if (!template?.after) return undefined;
  return {
    firstStep: template.after,
    ...(template.afterIsImportant && { firstStepIsImportant: true }),
  };
}

/** Every part is there and still runs the old version, so its data is what people work with. */
export function neverRan(app: App, note: UndoNote): boolean {
  if (note.hasRun || note.worked || note.undo || !note.images) return false;
  const areThere = Object.keys(note.images).every((service) =>
    app.services.some(
      ({ name, image }) =>
        name === service && image && !image.startsWith("sha256:"),
    ),
  );
  return areThere && compareImages(app, note) === "old";
}

/** Undefined when nobody can tell the version that every part runs, or ran before it was stopped. */
export function runningImages({
  services,
  state,
  startInstalls,
}: App): Record<string, string> | undefined {
  // Without containers, these are the versions that Git has, which may never have run.
  const isOnlyWanted =
    startInstalls ||
    state === "unknown" ||
    (state === "starting" && services.every((one) => one.state === "stopped"));
  if (isOnlyWanted) return undefined;
  const isKnown = services.every(
    ({ image }) => image && !image.startsWith("sha256:"),
  );
  return services.length > 0 && isKnown
    ? Object.fromEntries(services.map(({ name, image }) => [name, image]))
    : undefined;
}

/** Whether the parts of an app run the old images of an update, at least one new one, or others. */
export function compareImages(
  { services }: App,
  { images = {} }: Pick<UndoNote, "images">,
): "old" | "new" | "other" {
  let result: "old" | "new" = "old";
  for (const { name, image } of services) {
    const step = images[name];
    // Nobody knows the version of a part that isn't there or that has lost its name.
    if (!step || !image || image.startsWith("sha256:")) continue;
    // The new one first, because the two can differ in their content alone.
    if (sameImage(image, step.to)) result = "new";
    else if (!sameImage(image, step.from)) return "other";
  }
  return result;
}

/** The part of a name that `gitFile` writes that people know. */
export const pathOf = (file: string): string => file.replace(/^[^:]*:/, "");
