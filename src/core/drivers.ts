import type {
  Alert,
  App,
  AppAction,
  AppUpdate,
  Automation,
  Bookmark,
  ConfigSource,
  Connection,
  Level,
  Link,
  LogLine,
  Machine,
  OtherChanges,
  Pool,
  Vm,
  VmAction,
} from "./types.ts";

/**
 * What a driver tells the den. A driver sends a key only when it has read it, and it always sends the
 * full list of its own entries. When a system stops answering, the driver reports that in
 * `connection` and sends nothing else, so the last known values stay on screen.
 */
export type DriverUpdate = {
  connection?: Pick<Connection, "state" | "problem">;
  /** Joined with what other drivers know about the same machine. */
  machines?: (Pick<Machine, "id"> & Partial<Machine>)[];
  apps?: App[];
  bookmarks?: Bookmark[];
  vms?: Vm[];
  pools?: Pool[];
  alerts?: Alert[];
  automations?: Automation[];
  configSources?: ConfigSource[];
  /** Only for apps that are made from files in Git. */
  appFiles?: AppFiles[];
  /** Versions that wait in Git. The den finds the app of each one through the files that it changes. */
  updates?: ProposedUpdate[];
};

export type AppFiles = {
  appId: string;
  /** As `gitFile` writes them. */
  files: string[];
  undeployed?: Undeployed;
  /** The commit that the app was last started from, in the way that its system writes it. */
  runs?: string;
  /** The app can't be started again from its files, for example because it runs Komodo itself. */
  locked?: true;
  /**
   * The den or the way to the other apps depends on it, or someone has said that nothing may stop it. It is
   * set whatever state the app is in, and nobody can stop it, remove it or take its updates back here.
   */
  needed?: true;
};

/**
 * How the files of an app in Git differ from those that it was last started from. Only set when the
 * system knows both.
 */
export type Undeployed = OtherChanges & {
  /** When only versions differ: the image that each of these services gets. */
  images?: Record<string, string>;
  /** The id of what each changed file holds in Git now, by the name that `gitFile` writes. */
  contents: Record<string, string>;
};

/** What a driver knows about a new version. The last entries stay in the den. */
export type ProposedUpdate = AppUpdate & {
  /** Every file that it changes, as `gitFile` writes them. */
  files: string[];
  /** The full image of each service that it changes, as it is afterwards. */
  images: Record<string, string>;
  /** For settings: the `contentId` of each file that was saved. The content itself may hold a secret. */
  contents?: Record<string, string>;
  /** For settings: the newest `AppFiles.runs` that doesn't have them. Any other one does. */
  replaces?: string;
};

/** A file as Git has it now. */
export type FileInGit = {
  /** As `gitFile` writes it. */
  file: string;
  /** Names this content. Another content has another one. */
  version: string;
  text: string;
};

export type SettingsChange = {
  /** Only those that change. `seen` is the version that the person started from. */
  files: { file: string; seen: string; text: string }[];
  /** For the history of Git. */
  message: string;
  images: ProposedUpdate["images"];
  replaces?: string;
};

/** One spelling for a file in Git, so that two drivers can mean the same one. */
export function gitFile(repo: string, branch: string, path: string): string {
  return `${repo.toLowerCase()}@${branch}:${path}`;
}

export type Report = (update: DriverUpdate) => void;

/** Tells a person what a running change is doing. */
export type Progress = {
  /** Finishes the current step and starts the next one. */
  step: (title: string, options?: { restartsDen?: boolean }) => void;
};

export interface Driver {
  readonly id: string;
  /** For people, for example "Apps". */
  readonly name: string;
  /** Connects, keeps reporting and reconnects by itself until `signal` aborts. It never throws. */
  run(report: Report, signal: AbortSignal): Promise<void>;
  /** A machine has joined or was removed. */
  machinesChanged?(): void;
}

/**
 * Each method resolves when the change is really done, and throws a `Problem` when it isn't. It must
 * end some day, because nobody can change the same thing again before that.
 */
export interface AppsDriver extends Driver {
  /** With a `version`, "update" first puts that into Git, and ends when the app runs it and is healthy. */
  changeApp(
    appId: string,
    action: AppAction,
    progress: Progress,
    version?: NewVersion,
  ): Promise<void>;
  /** Asks Git for news about the files of an app. The result arrives through `Report`. It never fails. */
  checkFiles(appId: string): Promise<void>;
  /** The last `lines` lines, then new ones until `signal` aborts. */
  appLogs(
    appId: string,
    lines: number,
    signal: AbortSignal,
  ): AsyncIterable<LogLine[]>;
  runAutomation(automationId: string, progress: Progress): Promise<void>;
  /** Asks Git for news. The result arrives through `Report`. */
  checkConfig(sourceId: string): Promise<void>;
  /**
   * Looks at Git again first, and refuses when it finds another commit than `commit`, the one that the
   * person saw. A source without commits is applied as it is.
   */
  applyConfig(
    sourceId: string,
    commit: string | undefined,
    progress: Progress,
  ): Promise<void>;
  /** Missing when apps don't come from files in Git, so that nothing can be installed. */
  installs?: AppInstalls;
}

/** Makes apps from files in Git and takes them away again. Every method may be called again after a failure. */
export interface AppInstalls {
  /** What a new app on this machine can build on. */
  site(machineId: string): Promise<InstallSite>;
  /** The files in Git that make this app, next to its Compose file. `read` gives the ones that exist. */
  plan(app: NewApp, read: ReadGit): Promise<{ file: string; text: string }[]>;
  /** Which of these names have a value already, and whether each was stored with this mark. */
  findSecrets(names: string[], mark: string): Promise<Map<string, boolean>>;
  /** Why this value can't be stored, in a sentence for people that never repeats it. */
  secretProblem?(value: string): string | undefined;
  /** Refuses a name that has a value already. */
  addSecrets(values: Record<string, string>, mark: string): Promise<void>;
  /** Those that don't exist are fine, and those without the mark stay. */
  removeSecrets(names: string[], mark: string): Promise<void>;
  /**
   * Makes the app from its files and starts it. `has` tells whether a commit has them. It ends when every
   * part is healthy.
   */
  add(
    app: Pick<NewApp, "machineId" | "name">,
    has: (commit: string) => Promise<boolean>,
    progress: Progress,
  ): Promise<void>;
  /**
   * What stands in Git for an app and for no other one, and what the files are without it. With
   * `composeFile`, as `gitFile` writes it, the app is the one that is made from this file, whatever else has
   * its name by now. Without it, the app is the one that runs.
   */
  planRemoval(
    appId: string,
    read: ReadGit,
    composeFile?: string,
  ): Promise<GitChange[]>;
  /** Stops the app and removes everything but its files. It is fine if that has happened already. */
  takeDown(appId: string): Promise<void>;
  /**
   * Makes Komodo and the like forget an app that isn't in Git anymore. Resolves to the full path of a file
   * with the app's passwords that couldn't be deleted, if there is one.
   */
  forget(appId: string): Promise<string | undefined>;
  /**
   * What the parts of an app can write to: folders of the machine, and the names of places that Docker
   * manages, which nobody can copy or delete here.
   */
  foldersOf(appId: string): Promise<{ folders: string[]; managed: string[] }>;
  /**
   * The names of everything on the machine that has this folder or one below it open, also if it's stopped.
   * The parts of the app `exceptAppId` don't count.
   */
  usersOf(
    machineId: string,
    path: string,
    exceptAppId?: string,
  ): Promise<string[]>;
  /** Downloads images that the machine doesn't have, so that a later start can't fail because of them. */
  fetchImages(machineId: string, images: string[]): Promise<void>;
  /**
   * Does one piece of work with the files of an app. The list is closed on purpose: no job is a command.
   * There is one job at a time for each folder. Asked again with the same `id`, it waits for the job that
   * runs or gives the result of the one that ended. Another `id` is refused while one runs. "copy-back"
   * and "delete" are refused while anything uses the folder.
   */
  runFolderJob(
    machineId: string,
    id: string,
    job: FolderJob,
  ): Promise<FolderFacts>;
  /**
   * Ends the "copy-back" with this `id` for good and removes its unfinished copy. "untouched" when the
   * folder still holds what it held before, and "replaced" when the job was done already. Refuses with
   * status 409 while the job runs and once its copy is complete but not in place yet, because then only
   * going on helps. Without this method, a copy that was begun can't be given up.
   */
  stopCopy?(
    machineId: string,
    id: string,
    path: string,
  ): Promise<"untouched" | "replaced">;
}

export type NewApp = {
  machineId: string;
  /** Lower case with dashes. It names the folder in Git too. */
  name: string;
  compose: string;
  /** Where its Compose file is or will be, as `gitFile` writes it. Everything else goes with this one. */
  composeFile: string;
  /** The names of the stored secrets, by the names that the Compose file uses for them. */
  secrets: Record<string, string>;
};

export type InstallSite = {
  /** Why nothing can be installed there now, in words for people. */
  problem?: string;
  /** Names that a new app can't have. */
  takenNames: string[];
  /** The Compose file of a new app, as `gitFile` writes it. */
  composeFile: (name: string) => string;
  /** How apps on this machine get an address of their own. Missing when none of them has one. */
  address?: {
    /** What the addresses of the others end with, such as "example.com". */
    domain?: string;
    networks: string[];
    labels: (
      name: string,
      host: string,
      port: number,
    ) => Record<string, string>;
  };
  /** The folder in which most other apps have theirs. */
  dataFolder?: string;
  /** What the person should know before, in whole sentences. */
  notes?: string[];
};

/** Resolves to undefined for a file that Git doesn't have. */
export type ReadGit = (file: string) => Promise<FileInGit | undefined>;

/** One file in a commit. `seen` is the version that it replaces, and a missing `text` deletes it. */
export type GitChange = { file: string; seen?: string; text?: string };

/** The folder of one app, as the den made it. Nothing without this mark in it is ever deleted. */
export type MarkedFolder = { path: string; mark: string };

export type FolderJob =
  /** Makes the folder with its mark, or continues with one that has it or is empty. */
  | ({
      kind: "make";
      folders: string[];
      /** Numbers of the user and the group. */
      owner?: string;
    } & MarkedFolder)
  | { kind: "measure"; path: string }
  /**
   * Makes `path` hold exactly what `from` holds. It changes nothing before it has a whole copy, and goes
   * on from there when it was cut off. Once it's done, the same `id` never copies again.
   */
  | { kind: "copy-back"; path: string; from: string }
  | ({ kind: "delete" } & MarkedFolder);

/** What a job found at the end. */
export type FolderFacts = { usedBytes: number; freeBytes: number };

/** What an update needs to know about a version that waits in Git. */
export type NewVersion = Pick<ProposedUpdate, "files" | "images"> & {
  /**
   * Puts it into Git, unless it is there already. The driver calls this only when nothing on its own
   * side stands in the way anymore, because it can't be called back. `runs` is that of `AppFiles`.
   */
  accept: (runs?: string) => Promise<void>;
  /** The id of the `Undeployed` that the person knew of. The driver refuses when there is more by now. */
  undeployed?: string;
  /** Set when it is a change of settings and not a new version. Images say nothing about those. */
  settings?: {
    contents: NonNullable<ProposedUpdate["contents"]>;
    /** As `UpdatesDriver.findSettings`. */
    findIn: (commit: string) => Promise<"exact" | "older" | undefined>;
  };
  /** Called when the app runs it. */
  arrived: () => void;
};

/** Finds new versions that were proposed in Git and accepts them, and changes files there. */
export interface UpdatesDriver extends Driver {
  /**
   * Looks at the version again first, and refuses when it isn't exactly the one that is given or when
   * anything speaks against it. It resolves at once when a try before this one already accepted it.
   */
  acceptUpdate(
    update: Pick<ProposedUpdate, "id" | "commit" | "files">,
    progress: Progress,
  ): Promise<void>;
  /** The app runs it, so there is nothing left to try again. */
  updateArrived(id: string): void;
  /** Plain text. */
  updateNotes(id: string): string | undefined;
  /** In the same order. */
  readFiles(files: string[]): Promise<FileInGit[]>;
  /**
   * Refuses when Git has another version of a file than the person saw. Afterwards the change is
   * reported as accepted until it has arrived, also by the next den. Resolves to its id.
   */
  saveSettings(change: SettingsChange, progress: Progress): Promise<string>;
  /**
   * Whether a commit is the one that brought these settings ("exact"), or builds on it ("older").
   * Undefined when it doesn't have them. The start of the commit's own id is enough. Rejects with a
   * `Problem` when nobody can tell now.
   */
  findSettings(
    id: string,
    commit: string,
  ): Promise<"exact" | "older" | undefined>;
  /**
   * The app was started from the commit `runs` after these settings were saved. That start may have
   * begun before, and they wait on then. Rejects when nobody can tell now.
   */
  checkSettings(id: string, runs: string): Promise<void>;
  /** Undefined when Git doesn't have the file. */
  readFile(file: string): Promise<FileInGit | undefined>;
  /**
   * Makes all changes in one commit, or none. It refuses when a file isn't the one that was seen, and does
   * nothing when Git has all of them already. Resolves to a commit that has them.
   */
  commit(changes: GitChange[], message: string): Promise<string>;
  /** Whether `commit` is this one or builds on it. The start of its id is enough. */
  hasCommit(own: string, commit: string): Promise<boolean>;
  /** Forgets accepted versions that name one of these images. Refuses while a merge has no known end. */
  withdraw(files: string[], images: Record<string, string>): Promise<void>;
}

/** A storage system that keeps the files of each app apart, so that they can be copied and put back. */
export interface DataDriver extends Driver {
  /** The machine whose apps it can keep data for. */
  readonly dataOf: string;
  /** Where the data of new apps can go, the best place first. */
  dataPlaces(): Promise<DataPlace[]>;
  /** Makes the data of an app, or continues with what has its mark. Resolves to its folder. */
  makeData(place: string, name: string, mark: string): Promise<AppData>;
  /** The data of an app with this name that uses these folders, if it is kept apart from everything else. */
  findData(name: string, folders: string[]): Promise<AppData | undefined>;
  /** How much it takes and how much is free. Undefined when it's gone. */
  measureData(data: AppData): Promise<FolderFacts | undefined>;
  /** Refuses when it doesn't have the mark. It is fine if it's gone already. */
  deleteData(data: AppData, mark: string): Promise<void>;
  /** A name that exists already is fine. */
  takeSnapshot(data: AppData, name: string): Promise<void>;
  hasSnapshot(data: AppData, name: string): Promise<boolean>;
  /** Shows the files of a snapshot in a folder of their own until it is closed. */
  openSnapshot(data: AppData, name: string): Promise<string>;
  closeSnapshot(data: AppData, name: string): Promise<void>;
  deleteSnapshot(data: AppData, name: string): Promise<void>;
}

/**
 * `id` is the storage system's own name for it. `stamp` never changes and belongs to nothing else, so data
 * that was made anew under the same name has another one. Every method refuses the wrong stamp.
 */
export type AppData = { id: string; path: string; stamp: string };
export type DataPlace = { id: string; path: string; freeBytes: number };

export interface VmsDriver extends Driver {
  changeVm(vmId: string, action: VmAction, progress: Progress): Promise<void>;
}

/** What `saveSettings` answers when somebody else was faster. */
export function changedInGit(): Problem {
  return new Problem(
    "The file in Git has changed since you opened it. Compare your settings with it and save again.",
    409,
  );
}

/** What an update answers when Git has more for an app than the person saw. */
export function moreChanges(name: string): Problem {
  return new Problem(
    `Git has other changes for ${name} by now. Look at them and try again.`,
    409,
  );
}

/** What an action installs besides what the person asked for. */
export function alsoInstalled(
  app: App,
  action: AppAction,
): OtherChanges | undefined {
  if (action === "update") return app.otherChanges;
  return action === "start" && app.startInstalls
    ? app.settingsInGit?.otherChanges
    : undefined;
}

/** What `applyConfig` answers when Git has moved on since the person looked. */
export function newerChanges(): Problem {
  return new Problem(
    "Git has newer changes. Look at them and apply again.",
    409,
  );
}

/**
 * What happened to one message on a topic of a messages system. Topic and id together name the
 * message. A later message with the same id replaces it.
 */
export type TopicEvent = { topic: string; id: string } & (
  | {
      kind: "message";
      message: TopicMessage;
      /** Set when it was sent before the den followed the topic, so it isn't news. */
      old?: boolean;
    }
  | { kind: "read" }
  | { kind: "deleted" }
);

export type TopicMessage = {
  /** ISO date */
  at: string;
  level: Level;
  /** The sender doesn't want it to make a sound. */
  silent: boolean;
  title?: string;
  text: string;
  tags: string[];
  /** What a tap on the message opens. */
  url?: string;
  /** More things to open. */
  links: Link[];
  attachment?: Link;
  /** A full address of an image. */
  icon?: string;
};

/** What a change throws when it did what it's called, but something that belongs to it failed. */
export class PartlyDone extends Error {
  override name = "PartlyDone";
  constructor(
    /** What became of it, for example "Home server restarted, but Photos didn't start". */
    readonly outcome: string,
    /** The next step, as in a `Problem`. */
    message: string,
  ) {
    super(message);
  }
}

/** An error whose message is written for the person who uses SnakeDen. */
export class Problem extends Error {
  override name = "Problem";
  /** The HTTP status that fits, when the problem reaches a browser. */
  constructor(
    message: string,
    readonly status = 502,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}
