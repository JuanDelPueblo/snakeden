import type {
  Alert,
  App,
  AppAction,
  AppUpdate,
  Automation,
  Backup,
  BackupEntry,
  Bookmark,
  ConfigSource,
  Connection,
  Level,
  Link,
  LogLine,
  Machine,
  MachineBackups,
  MachineLoad,
  PastLoad,
  OtherChanges,
  Pool,
  Share,
  SnapshotSchedule,
  Vm,
  VmAction,
} from "./types.ts";

/**
 * What a driver tells the den. A driver sends a key only when it has read it, and it always sends the
 * full list of its own entries. When a system stops answering, the driver reports that in
 * `connection` and sends nothing else, so the last known values stay on screen.
 */
export type DriverUpdate = {
  connection?: Pick<Connection, "state" | "problem" | "advice" | "tokens">;
  /** Joined with what other drivers know about the same machine. */
  machines?: (Pick<Machine, "id"> & Partial<Machine>)[];
  apps?: App[];
  bookmarks?: Bookmark[];
  vms?: Vm[];
  /** How busy its machines are. It can come every few seconds. */
  loads?: MachineLoad[];
  pastLoads?: PastLoad[];
  pools?: Pool[];
  shares?: Share[];
  snapshots?: SnapshotSchedule[];
  backups?: MachineBackups[];
  alerts?: Alert[];
  automations?: Automation[];
  configSources?: ConfigSource[];
  /** Only for apps that are made from files in Git. */
  appFiles?: AppFiles[];
  /** Versions that wait in Git. The den finds the app of each one through the files that it changes. */
  updates?: ProposedUpdate[];
  /** What has just happened, for the page of the connection. */
  events?: ConnectionEvent[];
};

export type AppFiles = {
  appId: string;
  /** As `gitFile` writes them. */
  files: string[];
  undeployed?: Undeployed;
  /** The commit that the app was last started from, in the way that its system writes it. */
  runs?: string;
  /** The image of each service as it is installed, also of those that `App.services` leaves out. */
  images?: Record<string, string>;
  /** Versions that its machine has found or built, and Git doesn't name yet. */
  found?: FoundVersion[];
  /**
   * Images that run in the place of others, which Git still names in `file` and which are gone for good.
   */
  renewed?: {
    file: string;
    images: { service: string; before: string; image: string }[];
  };
};

/** A version that comes after the one in Git. Its image is in a registry, or on the machine of the app. */
export type FoundVersion = {
  /** The folder of the app, for the history of Git. */
  app: string;
  /** The Compose file, as `gitFile` writes it. */
  file: string;
  /** Where to look at it. */
  url: string;
  /** Of the code, where that is known. */
  commit?: string;
  major: boolean;
  /** Its name doesn't tell how large the step is. */
  unsure?: true;
  /** Both as in `AppUpdate`. */
  why?: string[];
  highest?: string[];
  /** Full images. `source` is the repo that an image says it comes from. */
  images: {
    service: string;
    before: string;
    image: string;
    source?: string;
    /** The versions behind a tag such as "latest". */
    names?: { from: string; to: string };
  }[];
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
  /** Only those that change. `seen` is the version that the person started from, or empty for a new file. */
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
  step: (
    title: string,
    options?: {
      restartsDen?: boolean;
      /** The failed step and the result of restoring the previous state have separate outcomes. */
      recovery?: { failedAt?: string; status: "running" | "succeeded" };
    },
  ) => void;
  /** The current step didn't work, but the change goes on with others. */
  fail?: () => void;
  /**
   * Whatever happens to this den now, the next one can find out how the change ends. `job` is what the
   * driver needs for that in `resumeChange`. With `isPart`, more would have followed, which the next den
   * doesn't do.
   */
  continues?: (job: string, isPart?: boolean) => void;
};

/** What the page of a connection shows besides its state. */
export type ConnectionFact = {
  name: string;
  value: string;
  /** `value` is an ISO date. */
  isDate?: true;
};
export type ConnectionToken = {
  /** The name of its variable, such as "GITHUB_TOKEN". */
  name: string;
  /** What it's for, for example "Reads and changes the repository". */
  about: string;
  /** ISO date */
  endsAt?: string;
  /** Where to make a new one. */
  newAt?: Link;
  /** The service doesn't accept it anymore. */
  isRefused?: boolean;
  /** The den uses it already, but a restart would bring back the one before. */
  isUnsaved?: boolean;
};
export type NewToken = { name: string; value: string };

/** Something that has happened on a connection. Nothing in it may ever hold a secret. */
export type ConnectionEvent = {
  text: string;
  /** Whether something was saved there, or the service has refused that. The newest one counts. */
  kind?: "saved" | "refused";
};

/** What a driver can do with its connection. */
export type ConnectionDetails = {
  /** The page of the service. */
  link?: Link;
  /** A page of the app that belongs to it. `url` is only the path. */
  settings?: Link;
  /** Asks the service only for what it says quickly, and leaves out what isn't known. It never fails. */
  read(): Promise<{ facts: ConnectionFact[]; tokens: ConnectionToken[] }>;
  /** Asks the service at the address from the settings. Throws a `Problem` when it doesn't work. */
  test?(): Promise<void>;
  /**
   * Tries new tokens, all of them before any is used, and throws a `Problem` when one can't take the place
   * of the one before. Where the old one is of no use anymore, the driver uses the new one from here on,
   * because nothing could be saved otherwise. The answer has everything that has to be saved then: also
   * what was in use since an earlier try that didn't end well. Without any, it's only about those.
   * `installed` is for when a den that starts would use them.
   */
  tryTokens?(
    tokens: NewToken[],
  ): Promise<{ toSave: NewToken[]; installed: () => void }>;
};

export interface Driver {
  readonly id: string;
  /** For people, for example "Apps". */
  readonly name: string;
  /** Only for a service such as GitHub: what the den has it for. */
  readonly purpose?: string;
  /** Set for the one that says whether a machine answers. */
  readonly isMachine?: true;
  readonly details?: ConnectionDetails;
  /** Connects, keeps reporting and reconnects by itself until `signal` aborts. It never throws. */
  run(report: Report, signal: AbortSignal): Promise<void>;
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
  /**
   * Whether the app is or would be on a machine of this driver. Everything else there, such as a VM or a
   * backup, has an id that ends with the slash.
   */
  isFor?(appId: string): boolean;
  /**
   * Goes on with a change that began under another den, however long it takes. `job` is what
   * `Progress.continues` got.
   */
  resumeChange?(
    appId: string,
    job: string,
    progress: Progress,
    version?: Pick<NewVersion, "takeBack" | "arrived">,
  ): Promise<void>;
  /**
   * Puts the app and its data back to one of `App.earlier`. `installed` is that of `App`, and the driver
   * refuses when it is another one by now.
   */
  undoApp?(
    appId: string,
    earlier: string,
    installed: string,
    progress: Progress,
  ): Promise<void>;
  /**
   * Installs an app that Git has got a moment ago, and ends when it works. `contents` has the `contentId`
   * of each file by its path in the folder of the app. Nothing happens when it's there already.
   */
  installApp?(
    appId: string,
    contents: Record<string, string>,
    progress: Progress,
  ): Promise<void>;
  /** Lets the DNS server of a machine answer everything for five minutes, or ends that. */
  pauseBlocking?(machineId: string, isPaused: boolean): Promise<void>;
  /** Asks the machine whether anything of this app is installed. Throws when it doesn't answer. */
  hasApp?(appId: string): Promise<boolean>;
  /** Takes the app off its machine. Git still has it. */
  removeApp?(
    appId: string,
    options: { keepData: boolean; installed: string },
    progress: Progress,
  ): Promise<void>;
  /**
   * Encrypts secrets of an app for its machine, also of one that Git doesn't have yet. The answer is the
   * whole file with them. `seen` is the
   * version of the file that they were put into, or empty when Git had none.
   */
  sealSecrets?(
    appId: string,
    values: { name: string; value: string }[],
  ): Promise<{ file: string; seen: string; text: string }>;
  /** Asks Git for news about the files of an app. The result arrives through `Report`. It never fails. */
  checkFiles(appId: string): Promise<void>;
  /** The last `lines` lines, then new ones until `signal` aborts. */
  appLogs(
    appId: string,
    lines: number,
    signal: AbortSignal,
    /** The name of an `AppService`. Without it, the lines of all are mixed. */
    service?: string,
  ): AsyncIterable<LogLine[]>;
  runAutomation(automationId: string, progress: Progress): Promise<void>;
  /** Ends a run early, and resolves when it's over. */
  stopAutomation?(automationId: string): Promise<void>;
  /** What the run of now has said until here, or else the last one. */
  automationLog?(automationId: string): Promise<LogLine[]>;
  /** Asks the registries for new versions of all its apps. The result arrives through `Report`. */
  findVersions?(): Promise<void>;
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
  /** Keeps the changes of `ConfigSource.trial`. */
  keepConfig?(sourceId: string): Promise<void>;
}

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
  /** The app itself stays as it is, so one that is stopped isn't started for it. */
  leavesStopped?: true;
  /**
   * Called when the machine has tried this version, and the one before runs again. It puts that one back
   * into Git, or throws a `Problem` when somebody has changed the same lines.
   */
  takeBack?: () => Promise<void>;
  /** Nobody has asked for it. The driver then refuses a version that has failed on the machine before. */
  automatic?: true;
};

/** What the branch holds that machines install from. */
export type ConfigFiles = {
  commit: string;
  /** By their path from the top. A file that nobody has asked for is empty. */
  files: Map<string, string>;
};

/** A folder of an app that Git doesn't have yet. */
export type NewFolder = {
  /** "<machine>/<app>" */
  folder: string;
  /** The text of each file, by its path in the folder. */
  files: Record<string, string>;
  /** For the history of Git. */
  message: string;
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
  /**
   * Puts the version from before an accepted update back into Git, and remembers that this one went
   * wrong. It changes only what the update has changed. `message` is for the history of Git.
   */
  takeBackUpdate(id: string, message: string): Promise<void>;
  /**
   * Takes over all versions that machines have found. From then on, they wait for somebody, and accepting
   * one writes it into Git.
   */
  offerVersions?(versions: FoundVersion[]): void;
  /** Plain text. */
  updateNotes(id: string): string | undefined;
  /** In the same order. */
  readFiles(files: string[]): Promise<FileInGit[]>;
  /**
   * Changes files that belong to no app, all in one commit. `change` gets the text of the file, or nothing
   * when it isn't there, and may be called again when somebody else was faster.
   */
  changeFiles(
    files: { file: string; change: (text: string) => string }[],
    message: string,
  ): Promise<void>;
  /** Reads the files that `wanted` says yes to, and names all others. */
  readConfig(wanted: (path: string) => boolean): Promise<ConfigFiles>;
  /** Adds an app with one commit. Does nothing when Git has just these files, and refuses others. */
  addFolder(folder: NewFolder): Promise<void>;
  /**
   * Takes an app out of Git with one commit. With `only`, the `contentId` of each file by its path in the
   * folder, it refuses when the folder holds anything else.
   */
  removeFolder(
    folder: string,
    message: string,
    only?: Record<string, string>,
  ): Promise<void>;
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
}

/** What the registry says about an image now. */
export type ImageFacts = {
  /** With its digest, so that it always means the same, and with the best version that is known. */
  image: string;
  /** Missing when its tag moves on and nobody says which version it is. */
  version?: string;
  /** Folders that Docker would put into volumes of its own. */
  volumes: string[];
  /** Where it listens, such as "8080/tcp". */
  ports: string[];
  /** Who runs its program, as a number or a name. Missing for root. */
  user?: string;
};
/** Throws a `Problem` when the registry has no such image or doesn't answer. */
export type DescribeImage = (image: string) => Promise<ImageFacts>;

export interface VmsDriver extends Driver {
  changeVm(vmId: string, action: VmAction, progress: Progress): Promise<void>;
}

/**
 * Changes what a machine is, through its settings in Git. Its answers are about the machine with this id,
 * and `Machine.canChange` says whether there is one.
 */
export interface MachinesDriver extends Driver {
  hasMachine(machineId: string): boolean;
  /** Where the settings of the machine are in Git. */
  machineFile(machineId: string): string;
  /** What there is on the pools of the machine, for whoever chooses a place for something new. */
  findPlaces(machineId: string): Promise<Places>;
  /**
   * Encrypts secrets of the machine itself. The answer is the whole file with them, by its name as
   * `gitFile` writes it. `seen` is the `contentId` of the file that they were put into, or empty when Git
   * had none.
   */
  sealMachineSecrets(
    machineId: string,
    values: { name: string; value: string }[],
  ): Promise<{ file: string; seen: string; text: string }>;
  /**
   * Refuses when something else waits for this machine, because nobody has looked at that. `save` then
   * puts the new settings into Git, and answers with the whole text of the file. It gets the `contentId` of
   * the file that the machine has, and must refuse when Git has another one by now. Resolves when the
   * machine is as the new settings say. With `isTakenBack`, what waits is what has just failed here, and
   * goes away with it.
   */
  changeMachine(
    machineId: string,
    save: (seen: string) => Promise<string>,
    progress: Progress,
    isTakenBack?: true,
  ): Promise<void>;
  /** Saves how the disk of a VM is now. */
  saveVm(vmId: string, progress: Progress): Promise<void>;
  /** Saves it too, and then makes it one of `Vm.states`. */
  undoVm(vmId: string, state: string, progress: Progress): Promise<void>;
  deleteVmState(vmId: string, state: string, progress: Progress): Promise<void>;
  /**
   * Deletes what is left of a VM that isn't in Git anymore. Its disk goes only when it's named here, and
   * the machine refuses any other than the last one of this VM.
   */
  deleteVm(
    vmId: string,
    disk: string | undefined,
    progress: Progress,
  ): Promise<void>;
  /** The text console of a VM. Only one person can have it at a time. */
  openConsole(
    vmId: string,
    size: ConsoleSize,
    reader: ConsoleReader,
  ): OpenConsole;
}

export type Places = {
  pools: { name: string; freeBytes: number }[];
  /** Folders on them, such as "/mnt/tank/photos". */
  folders: string[];
  /** Files to install a system from. */
  isos: { path: string; bytes: number }[];
  /** The names of the disks of VMs, such as "tank/vms/dev". */
  disks: string[];
  /** The numbers of the users and groups that own something there. */
  owners: number[];
  /** There are more folders. */
  isCut?: boolean;
};

export type ConsoleSize = { columns: number; rows: number };
/** What somebody with the console of a VM hears. */
export type ConsoleReader = {
  tell: (bytes: Buffer) => void;
  /** Called once, at the end. */
  end: (problem?: Problem) => void;
};
export type OpenConsole = {
  input(bytes: Buffer): void;
  resize(size: ConsoleSize): void;
  close(): void;
};

/** Where a new copy of a machine goes. Its name and place are in Git, and the rest encrypted next to it. */
export type NewBackupSecrets = {
  /** Only for the first target, because all of a machine share it. */
  password?: string;
  /** How rclone signs in to a service, as rclone writes it. */
  rclone?: string;
};

/** One snapshot of a VM disk copy. */
export type VmCopySnapshot = { name: string; guid: string; at: string };

/** The copies of a VM disk, and the settings that they belong to. */
export type VmCopiesInfo = {
  /** The configured disk of the VM, which the copies are of. */
  disk: string;
  /** The configured dataset that holds the copies. */
  to: string;
  copies: VmCopySnapshot[];
};

/** What to restore from a VM disk copy, and where the new disk goes. */
export type VmCopyRestore = {
  /** The configured original disk, as the person saw it. */
  source: string;
  /** The configured dataset that holds the copies, as the person saw it. */
  to: string;
  snapshot: string;
  guid: string;
  /** The new disk. The original disk and the copies stay as they are. */
  disk: string;
};

export interface BackupsDriver extends Driver {
  /** `target` is the id of a `BackupTarget`, as everywhere here. */
  backUp(target: string, progress: Progress): Promise<void>;
  /** Ends what runs for a target. */
  stopBackup(target: string): Promise<void>;
  /** Reads everything there again. */
  checkBackups(target: string, progress: Progress): Promise<void>;
  /** Takes out what is damaged, and copies everything again. */
  repairBackups(target: string, progress: Progress): Promise<void>;
  /** Restores something to a place where nobody uses it, and compares it. */
  testRestore(target: string, progress: Progress): Promise<void>;
  /** Deletes those whose date can't be right. */
  removeFutureBackups(
    target: string,
    backups: string[],
    progress: Progress,
  ): Promise<void>;
  /** `item` is that of a `BackupItem`. A target that can't be asked says why. */
  listBackups(
    machineId: string,
    item: string,
  ): Promise<{
    backups: Backup[];
    problems: { target: string; text: string }[];
  }>;
  /** The empty path is the top. */
  browseBackup(
    target: string,
    backup: string,
    path: string,
  ): Promise<{
    entries: BackupEntry[];
    /** There are more. */ isCut?: boolean;
  }>;
  /** Puts a file or folder next to where it was, with the date in its name. */
  restoreFiles(
    from: { target: string; backup: string; path: string },
    progress: Progress,
  ): Promise<void>;
  /** Throws a `NeedsAgreement` when the backup isn't whole, unless `accepts` has the same words. */
  restoreApp(
    app: { machineId: string; name: string },
    from: {
      target: string;
      backup: string;
      /** The version of the app to run with it. */
      version: "now" | "then";
      accepts?: string;
    },
    progress: Progress,
  ): Promise<void>;
  /** After a new installation: every app that Git has and that isn't there yet, with its newest backup. */
  restoreMachine(target: string, progress: Progress): Promise<void>;
  /** The copies of the disk of a VM, with the configured disk and copy dataset. */
  listVmCopies(machineId: string, name: string): Promise<VmCopiesInfo>;
  /** Restores one copy to a new disk. The original disk and the copies stay as they are. */
  restoreVmCopy(
    machineId: string,
    name: string,
    request: VmCopyRestore,
    progress: Progress,
  ): Promise<void>;
  /**
   * Encrypts for the machine. The answer has whole files, by their names as `gitFile` writes them, and
   * what the service is called in them. That is another name when the given one belongs to an older one.
   */
  sealBackupSecrets(
    machineId: string,
    secrets: NewBackupSecrets,
  ): Promise<{ files: { file: string; text: string }[]; remote?: string }>;
  /** Where the settings of the machine are in Git. */
  machineFile(machineId: string): string;
  /** Asks Git for news, and resolves when the machine has this target. */
  waitForTarget(target: string): Promise<void>;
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

/** A system that passes messages on, sorted by topics. */
export interface TopicsDriver extends Driver {
  /** The web address that the den reaches it at. */
  readonly address: string;
  /** Follows exactly these from now on. Before the first call, it doesn't connect. */
  follow(topics: string[]): void;
  /** Those that are left out at the moment, each with a sentence that says why and what to do. */
  refused(): { topic: string; problem: string }[];
  /** Throws a `Problem` when the den can't follow this topic. */
  checkTopic(topic: string): Promise<void>;
  /** Sends a message to the topic. False when the den may only read there. */
  sendTest(topic: string): Promise<boolean>;
}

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

/** What a change throws when it would do something else than the person knows. Nothing has changed yet. */
export class NeedsAgreement extends Problem {
  override name = "NeedsAgreement";
  constructor(
    /** What the person has to know, and agrees to with the same words. */
    readonly asks: string,
    message: string,
  ) {
    super(message, 409);
  }
}
