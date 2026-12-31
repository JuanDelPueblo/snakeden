/**
 * The words that SnakeDen uses for everything it shows. Drivers translate vendor replies into these
 * types, and nothing outside a driver knows about ntfy or GitHub.
 */
import type { TokenEnd } from "../config/token-end.ts";

/** What a machine can do. Screens check for these, never for a vendor or operating system. */
export type Capability = "apps" | "storage" | "vms";

export type Machine = {
  /** Made from its first name, for example "home-server". */
  id: string;
  name: string;
  /** Null until the first answer arrives. */
  online: boolean | null;
  capabilities: Capability[];
  /** SnakeDen can add VMs and shares to it, and change them. */
  canChange?: true;
  // What follows stays as it was when a machine goes offline.
  /** It says how busy it is, so an entry in `loads` comes while it's online. */
  tellsLoad?: true;
  /** When the machine started, as an ISO date. */
  startedAt?: string;
  /** Set while it's offline and somebody knows, as an ISO date. */
  offlineSince?: string;
  /** What the agent on it says. Missing until the first report. */
  system?: MachineSystem;
  /** The public key that opens its secrets in Git, set while Git doesn't name it. */
  missingKey?: {
    /** The file that has to name it, as `gitFile` writes it. */
    file: string;
    publicKey: string;
    /** Git names another key for this machine, so its secrets have to be encrypted again. */
    hasOther: boolean;
  };
  /** Its agent doesn't answer or lost its key, so another command can set it up again. */
  canSetUpAgain?: true;
  /** The battery that keeps it running without power, when it looks after one. */
  ups?: Ups;
  /** The app on it that answers for the names at home. */
  dns?: HomeDns;
  /** What the last change of its settings couldn't do, for as long as it's still to do. */
  /** Why it takes over nothing from its machine.toml. */
  mistakesInGit?: MistakeInGit[];
  failedChanges?: {
    /** ISO date */
    at: string;
    changes: { title: string; problem: string }[];
  };
};

export type HomeDns = {
  appId: string;
  /** For example "Pi-hole". */
  name: string;
  answers: boolean;
  /** How many addresses of apps it gets from SnakeDen. */
  names: number;
  /** Those that it doesn't know, although it should. */
  missing: string[];
  /** Machines whose addresses only open over Tailscale, by their id. Pi-hole doesn't get their names. */
  closed?: string[];
  /** Why it can't get them. */
  problem?: string;
  /** The machine asks its own app for names, so it couldn't repair it. */
  asksItself?: true;
  /** Whether it blocks ads now. Missing when nobody knows. */
  blocks?: boolean;
  /** ISO date, when it blocks again by itself. */
  pausedUntil?: string;
};

export type Ups = {
  /** For example "APC Back-UPS ES 700G". */
  name?: string;
  power: "outlet" | "battery" | "unknown";
  /** ISO date, since when it runs on battery. */
  since?: string;
  isLow: boolean;
  needsNewBattery: boolean;
  /** In percent. */
  charge?: number;
  runtimeSeconds?: number;
  /** How much of what it can give is used, in percent. */
  load?: number;
  /** Why nobody knows how it is. */
  problem?: string;
};

/** What only a program on the machine itself can know. It stays as it was while that is silent. */
export type MachineSystem = {
  /** For example "AlmaLinux 10.3". */
  name: string;
  /** Names one run of the machine, from its start to its end. */
  bootId: string;
  disks: SystemDisk[];
  fileSystems: {
    path: string;
    fsType?: string;
    /** The mounted device, for example "sda2" on disk "sda". */
    device?: string;
    /** Physical disks reported by the machine, including all parents of a volume. */
    diskIds?: string[];
    usage: Usage;
    readOnly?: boolean;
    /** Set while there is an alert that it's almost full. */
    level?: Level;
    /** What apps and VMs take of it. Missing when nobody has counted yet. */
    appBytes?: number;
    vmBytes?: number;
    /** Set while an app hasn't been counted, so that nobody can say what the rest is. */
    isUncounted?: true;
  }[];
  /** Missing until the agent has looked for the first time. */
  updates?: SystemUpdates;
  /** Since when a restart is needed, as an ISO date. */
  restartNeededSince?: string;
  /** The system before the last update, when the machine can go back to it. */
  previous?: { id: string; name: string };
  /** What somebody has changed in the files of the system by hand. Undefined when nobody knows. */
  changedFiles?: { files: ChangedFile[]; isCut?: boolean };
  /**
   * Set when the system isn't SnakeDen's. On Debian the agent is a service that also looks after what
   * machine.toml names. As a container it only runs the apps, on something like TrueNAS.
   */
  host?: "debian" | "container";
  /** The den has a newer agent for it. */
  agentUpdate?: true;
  /** The same for an agent next to another system that somebody has to update by hand: the version to take. */
  newerAgent?: string;
  /** Set while it can't be changed here, for example because two machines use its key. */
  problem?: string;
};

export type SystemUpdates = {
  /** When the last look succeeded, as an ISO date. */
  checkedAt?: string;
  /** Why the last look for updates failed. */
  problem?: string;
  /** That is because the update isn't signed by whoever makes the system. */
  isRefused?: boolean;
  /** The version that runs. `describeVersion` puts its name into words. */
  runs?: { name: string; builtAt?: string };
  /**
   * The new version of the system that waits. It gets ready while the machine runs, and starts with a
   * restart. The `id` names exactly this one, so that nobody agrees to another.
   */
  available?: {
    id: string;
    from?: string;
    to: string;
    /** Since when there has been an update, maybe an earlier one. ISO date */
    since?: string;
    /** It's on the disk of the machine, which can start it at any time. */
    isDownloaded?: boolean;
    /** It closes a serious security hole that the version that runs has. */
    isUrgent?: boolean;
    /** When this machine first heard of that. ISO date */
    urgentSince?: string;
    /** The machine has tried it, and went back by itself. */
    failedBefore?: boolean;
    /** Why it couldn't be downloaded. */
    problem?: string;
  };
  /** Since when the machine stays with an older version, as an ISO date. */
  pausedAt?: string;
  /** The version that somebody has chosen, and that the machine went back from by itself. */
  wentBackFrom?: string;
  /** The versions that it can go to, newest first. */
  versions?: string[];
  /**
   * The updates that wait on a machine with its own Debian. `checkedAt` is then when Debian has fetched its
   * list. Missing when nobody knows.
   */
  debian?: DebianUpdates;
};

export type DebianUpdates = {
  /** Names exactly these versions, so that nobody agrees to others. */
  id: string;
  /** Those for security come first. The end can be missing. */
  waiting: { name: string; from: string; to: string; isSecurity?: boolean }[];
  /** All of them. */
  count: number;
  /** Packages that have a new version and stay as they are. */
  held?: string[];
  /** The den can ask the machine to install them. */
  canInstall?: boolean;
};

export type ChangedFile = {
  id: string;
  /** For example "/etc/hosts". */
  path: string;
  kind: "added" | "changed" | "removed";
  /** What is different, where only a part of it counts. */
  note?: string;
  /** Whether it surely holds no secret, so that its difference can be shown. */
  canShow?: boolean;
};

/** A disk as the machine sees it, whether or not it is part of a pool. */
export type SystemDisk = {
  id: string;
  /** For example "sda". */
  name: string;
  model?: string;
  serial?: string;
  sizeBytes: number;
  kind: Disk["kind"];
  condition: "healthy" | "failing" | "unknown";
  /** What is wrong with it, set when it's failing. */
  problem?: string;
  temperatureC?: number;
  hoursOn?: number;
  canTest?: boolean;
  /** The newest self-test, or the one that runs. */
  selfTest?: {
    length: "short" | "long" | "other";
    /** From 0 to 1, while it runs. */
    progress?: number;
    /** Missing while it runs or when it was cancelled. */
    passed?: boolean;
    /** ISO date */
    at?: string;
  };
};

export type Usage = { usedBytes: number; totalBytes: number };

export type RunState =
  | "running"
  | "starting"
  | "stopped"
  /** Some services run and others don't. */
  | "partial"
  /** Running, but its own health check fails. */
  | "unhealthy"
  | "unknown";

/** One Compose project on one machine. */
export type App = {
  /** "<machine id>/<app name>" */
  id: string;
  machineId: string;
  name: string;
  description?: string;
  /** A full address of an image. */
  icon?: string;
  group?: string;
  state: RunState;
  services: AppService[];
  /** The first link is the one that the app's tile opens. */
  links: AppLink[];
  /** Whether there is something that "update" can install. */
  updateAvailable: boolean;
  /**
   * New versions that Git doesn't have yet or the app doesn't run yet, the next one to accept first. "update" accepts one without a
   * problem. When all of them have one, it does what it always does for an app without any.
   */
  updates?: AppUpdate[];
  /** Why nobody knows whether there are others, in words for people. */
  versionsProblem?: string;
  /** Why Git still names another version than the one that runs, in words for people. */
  unsavedVersion?: string;
  /** Only next to `updates`: what else Git has for this app. Every update installs it too. */
  otherChanges?: OtherChanges;
  /**
   * Its settings are in files in Git that the den can change. New settings also install whatever else
   * Git has for the app.
   */
  settingsInGit?: { otherChanges?: OtherChanges };
  /** Nothing is left of it, or a part has never run, so "start" makes it from what Git has now. */
  startInstalls?: true;
  /** The actions that make sense for this app. SnakeDen never offers to stop what it depends on. */
  actions: AppAction[];
  /** How much space the app's data takes, where the machine can tell. */
  dataBytes?: number;
  /** Why it can't be installed yet, for one that only Git has. */
  installProblem?: string;
  /** Why its machine refuses what Git has for it now. */
  mistakesInGit?: MistakeInGit[];
  /** Its machine is changing it or runs one of its automations, whoever has started that. */
  isBusy?: true;
  /** New versions are installed without asking, as soon as nothing speaks against them. */
  updatesItself?: true;
  /** Names the version that is installed, so that nobody changes another one by mistake. */
  installed?: string;
  /** Moments that the app can go back to, with its data. Newest first. */
  earlier?: EarlierState[];
  /** Whether it can be taken off its machine here. */
  canRemove?: true;
  /** Set when its machine can take over changes of its automations. The time zone is that of schedules. */
  automations?: { timeZone: string };
};

/** Something in the config repo that a person has to correct there. */
export type MistakeInGit = {
  /** From the folder of the machine, for example "wiki/compose.yaml". */
  path: string;
  line?: number;
  /** What is wrong, and what to do. */
  text: string;
  /** Set when the path is that of a folder, or of a file that isn't there and should be. */
  kind?: "folder" | "missing";
  /** Where it can be corrected. */
  url?: string;
};

/** An app as it was right before it changed. */
export type EarlierState = {
  id: string;
  /** ISO date */
  at: string;
  /** What came after it. */
  before: "update" | "undo" | "restore";
  /** The image of each service at that time. */
  images: { service: string; image: string }[];
};

export type AppService = {
  name: string;
  image: string;
  state: RunState;
};

export type Link = { label: string; url: string };
export type AppLink = Link & {
  /**
   * Set when the link opens a part of the app that people know by its own name, such as Sonarr in an
   * app called Media. `label` is then that name, and the link gets a tile of its own in place of a
   * tile for the app. Actions still change the whole app.
   */
  tile?: AppTile;
};
export type AppTile = {
  /** The name of the `AppService` behind the link, which has its own state. */
  service: string;
  description?: string;
  /** A full address of an image. */
  icon?: string;
  group?: string;
};
export type AppAction = "start" | "stop" | "restart" | "update";

/**
 * A new version of an app that waits in Git until someone accepts it, or new settings that Git has and
 * the app doesn't use yet.
 */
export type AppUpdate = {
  id: string;
  /** The commit that was looked at. Another one could hold something else. */
  commit: string;
  /** Where to read about it. */
  url: string;
  /** Usually one. Images that belong together can move together. */
  changes: { service: string; from: string; to: string }[];
  /** The first number of a version goes up, so the app may work differently afterwards. */
  major: boolean;
  /** Nothing proves that it's only a small step, so a person has to choose it. */
  unsure?: true;
  /** What is known about that, in sentences. */
  why?: string[];
  /** Versions that are out already, but only after major ones that come in between. */
  highest?: string[];
  hasNotes: boolean;
  /** Git has it already, but the app doesn't run it. Updating then only does the rest. */
  accepted?: true;
  /** It is a change of settings that was made here. `changes` is empty and `accepted` is set then. */
  settings?: true;
  /** This version was tried before and went wrong. Nobody installs it again without being asked. */
  failedBefore?: true;
  /** Why it can't be accepted now, in words for people. */
  problem?: string;
};

/** Changes in the files of an app that Git has and the app doesn't run. */
export type OtherChanges = {
  /** Names exactly these changes, so that nobody agrees to others. */
  id: string;
  files: {
    path: string;
    url: string;
    /** A unified diff. Missing when it would be too long to read here. */
    diff?: string;
  }[];
};

/** A link to something that is not an app, such as a router's own web page. */
export type Bookmark = {
  name: string;
  url: string;
  icon?: string;
  group?: string;
  /** Only links created in Edit Home can be edited or removed there. */
  linkId?: string;
};

export type Vm = {
  /** "<machine id>/<vm name>" */
  id: string;
  machineId: string;
  name: string;
  state: RunState;
  cpus: number;
  memoryBytes: number;
  startsWithMachine: boolean;
  /** Where it can be reached, as far as its machine has heard from it. */
  address?: string;
  /** Missing from an older agent. */
  network?: VmNetwork;
  /** The snapshots of its disk, newest first. Undefined when it can't have any. */
  states?: VmSavedState[];
  /** The path of a file, or the name of a volume such as "tank/vms/dev". */
  disk?: string;
  actions: VmAction[];
  /** Why it doesn't run or can't be changed, where the machine knows. */
  problem?: string;
};
export type VmNetwork = {
  /** Each network card, the one into the network at home first. */
  cards: {
    name: string;
    mac: string;
    /** The bridge or network that it's connected to, such as "br0". */
    network?: string;
    /** That is the network at home, and not one inside of the machine. */
    isHome?: true;
    /** Missing while the VM is off. */
    isUp?: boolean;
    /** The one that is best to use comes first. */
    addresses: string[];
  }[];
  /** What else the VM is connected with, such as Tailscale. */
  others: { name: string; addresses: string[] }[];
  /** Whether a program in the VM says all of this. Missing while the VM is off. */
  hasTools?: boolean;
  /** Where the VM was reached before. Only when it has no address now. */
  lastAddress?: string;
};
/** Seen from the VM, since its start. */
export type VmTraffic = {
  receivedBytes: number;
  sentBytes: number;
  /** Over the last few seconds. Missing right after the start. */
  receivedPerSecond?: number;
  sentPerSecond?: number;
};
export type VmSavedState = {
  id: string;
  /** ISO date */
  at: string;
  /** Saved by itself, before the VM went back to an older one. */
  isBeforeUndo?: true;
};
export type VmAction = "start" | "stop" | "restart";

export type Pool = {
  /** "<machine id>/<pool name>" */
  id: string;
  machineId: string;
  name: string;
  /** Where the root dataset is mounted, when reported. */
  mountPath?: string;
  condition: "healthy" | "degraded" | "failed" | "unknown";
  /** What is wrong, set when the condition isn't healthy. A title that also makes sense on other pages. */
  problem?: string;
  /** What to do about it. */
  advice?: string;
  usage: Usage;
  /** How many more disks can fail from now on without losing data. */
  toleratesFailures: number;
  disks: Disk[];
  /** The last full check for damaged data, as an ISO date. Null when there was none, missing when unknown. */
  checkedAt?: string | null;
  /**
   * What takes the space, largest first. Nothing counts twice. A storage driver doesn't know which apps
   * exist, so it makes `appId` from the machine and the folder name. The den removes an `appId` that no
   * app has, and uses the others for the app's `dataBytes`.
   */
  contents: {
    label: string;
    bytes: number;
    appId?: string;
    /** For the disk of a VM. */
    vmId?: string;
    /** For a folder that is shared. */
    shareId?: string;
    /** Unset for files, and for whatever nobody can name. */
    kind?: "apps" | "vms" | "snapshots" | "system" | "reserved";
  }[];
};

/**
 * How busy a machine was a moment ago. It changes every few seconds, so it has a place of its own, and
 * the large lists of machines and apps stay as they are.
 */
export type MachineLoad = {
  machineId: string;
  /** How many threads its processor has. */
  threads?: number;
  /** How many of them are busy, for example 0.5. */
  cores?: number;
  memory?: Usage;
  /** What its apps and VMs that run need of that. The system needs the rest. */
  apps: Needs[];
  vms: (Needs & { cards?: ({ mac: string } & VmTraffic)[] })[];
};
/** How busy a machine was in the last hour. */
export type PastLoad = {
  machineId: string;
  /** Shares from 0 to 1, one for each minute, oldest first. Null when nobody has measured. */
  processor: (number | null)[];
  memory: (number | null)[];
  /** The highest moments, which the averages of the minutes don't show. */
  highest: { processor: number; memory: number };
};
export type Needs = { id: string; cores?: number; memoryBytes: number };

/** A folder that a machine shares with others. */
export type Share = {
  /** "<machine id>/<name>" */
  id: string;
  machineId: string;
  /** Missing for one that has only its folder, because a single client uses it. */
  name?: string;
  path: string;
  /** Those who can open it: users, or the address of a client. */
  clients: string[];
  /** Those of them who can also change what is in it. */
  writers: string[];
  /** Why nobody can use it now. */
  problem?: string;
};

/** When a machine saves how a folder was, so that older versions of files can come back. */
export type SnapshotSchedule = {
  /** "<machine id>/<folder>/<schedule>" */
  id: string;
  machineId: string;
  /** For example "tank/photos". */
  folder: string;
  /** In words, for example "Every day at 04:00". */
  schedule: string;
  /** How many stay. */
  keep: number;
  /** ISO dates */
  lastAt?: string;
  nextAt?: string;
  /** Why the last one failed. */
  problem?: string;
};

export type Disk = {
  name: string;
  model?: string;
  sizeBytes: number;
  kind: "hdd" | "ssd" | "unknown";
  condition: "healthy" | "failed" | "unknown";
  temperatureC?: number;
};

/** What a machine copies to other places, and where. There is one entry for each machine that can do it. */
export type MachineBackups = {
  /** That of the machine. */
  id: string;
  machineId: string;
  /** Why there are fewer than somebody has asked for. */
  problem?: string;
  /** Where the copies go. Empty until somebody has set up the first one. */
  targets: BackupTarget[];
  /** Everything that could be lost, also what has no backup. */
  items: BackupItem[];
  /** There is a password for the backups already, which all targets of the machine share. */
  hasPassword: boolean;
  /** Pools that a copy could go to. */
  pools: string[];
  /** Disks that somebody has plugged in and that nothing uses. */
  disks: { uuid: string; name: string; sizeBytes: number }[];
};

export type BackupTarget = {
  /** "<machine id>/<name>" */
  id: string;
  /** For example "Google Drive". */
  name: string;
  kind: "cloud" | "server" | "folder" | "disk";
  /** What runs now. */
  busy?: { step: string; startedAt: string };
  /** The last time that everything was copied without a problem, as an ISO date. */
  goodAt?: string;
  last?: {
    at: string;
    succeeded: boolean;
    /** Somebody or a restart has ended it. */
    interrupted?: true;
    message?: string;
  };
  /** ISO date. Missing for a disk that somebody has to plug in. */
  nextAt?: string;
  /** Only for a disk that somebody plugs in. */
  disk?: { isThere: boolean; seenAt?: string; mayBeRemoved: boolean };
  /** What the backups take there. */
  bytes?: number;
  freeBytes?: number;
  /** When all of it was last read again, as an ISO date. */
  checkedAt?: string;
  /** The last try to restore something from it. */
  test?: { at: string; succeeded: boolean; message: string };
  problems: BackupProblem[];
};

export type BackupProblem = {
  kind: "late" | "failed" | "damaged" | "test" | "away" | "clock";
  /** What is wrong and what to do. */
  text: string;
  /** Backups with a date that can't be right. They can be deleted. */
  backups?: string[];
};

/** Where an item is in the backup that runs to one place. "uploaded" isn't a good copy yet. */
export type BackupRun = {
  state: "waiting" | "uploading" | "uploaded" | "failed";
  /** How much of it is uploaded, when that is known. */
  percent?: number;
};

/** What is copied and restored as one. */
export type BackupItem = {
  /** "app:wiki", "folder:/mnt/tank/photos", "vm:dev" or "machine" */
  id: string;
  kind: "app" | "folder" | "vm" | "machine";
  name: string;
  /** Set for an app that is on the machine. */
  appId?: string;
  /** The newest good copy in each place that it goes to, and what runs there now. */
  copies: { target: string; at?: string; bytes?: number; run?: BackupRun }[];
  /** Somebody has decided that it needs none. */
  isLeftOut?: true;
  /** Why it can't be copied now. */
  problem?: string;
  /** What isn't in the copies, although somebody may think so. */
  note?: string;
};

/** One copy of one item, as a target has listed it. */
export type Backup = {
  id: string;
  target: string;
  /** ISO date */
  at: string;
  /** That of the `BackupItem`. */
  item: string;
  bytes?: number;
  files?: number;
  /** Something is missing in it. */
  isIncomplete?: true;
  /** Its date can't be right. */
  isFromFuture?: true;
};

/** Something in a folder of a backup. */
export type BackupEntry = {
  name: string;
  kind: "file" | "folder" | "other";
  bytes?: number;
  changedAt?: string;
};

export type Level = "info" | "warning" | "critical";

/** A problem that exists now. It disappears when its source says that it is over. */
export type Alert = {
  /** Stays the same while the same problem lasts. */
  id: string;
  machineId?: string;
  /** The app that it is about. */
  appId?: string;
  /** The pool that it is about. */
  poolId?: string;
  /** The disk that it is about, one of `MachineSystem.disks`. */
  diskId?: string;
  /** The VM that it is about. */
  vmId?: string;
  /** Set when it is about pools, disks or backups. */
  isAboutStorage?: boolean;
  shareId?: string;
  snapshotId?: string;
  isAboutBackups?: true;
  /** Set when it's about many changes that wait in Git. */
  isAboutGit?: true;
  source: ConnectionId;
  level: Level;
  /** Everything that somebody has to know, in one short line. Lists and notifications have nothing else. */
  title: string;
  /**
   * More about it, for the page that it leads to and for the command line. Leave it out where that page shows
   * it already, and for advice that everybody knows.
   */
  text?: string;
  /** What to say when it's over, where "Resolved: " in front of the title would sound wrong. */
  endTitle?: string;
  /**
   * The card on the page of the machine that it leads to, also when it's about an app. Without one, an alert
   * about nothing else leads to "system".
   */
  part?: MachinePart;
  /** ISO date */
  since: string;
};

export type MachinePart =
  "system" | "updates" | "ups" | "in-use" | "dns" | "home-den";

/** The code of a project, and what counts as new there: a commit on a branch, or a tag. */
export type Project = { repo: string; ref: string };

/** Something that can be run on demand or on a schedule. */
export type Automation = {
  id: string;
  /** Says enough on its own, for example "Clean up in Wiki". */
  name: string;
  /** Only its own name, for where the app stands next to it. */
  shortName?: string;
  appId?: string;
  running: boolean;
  /** A schedule in words, for example "Every day at 04:00". */
  schedule?: string;
  nextRunAt?: string;
  /** It runs when this project has something new. */
  waitsFor?: Project;
  /** Set for one that builds an image. */
  builds?: {
    /** The version that was built last. */
    newest?: string;
    /**
     * The folder in Git that the image is built from, by its path in the one of the app. A change there
     * starts a build too.
     */
    folder?: string;
  };
  /** Since when it's there. A run from before belongs to another one with the same name. */
  since?: string;
  /** Somebody has turned it off, so it only runs when somebody asks. */
  isOff?: true;
  /** Why nobody can tell whether there is something new. */
  problem?: string;
  /** Set when a run can be stopped, and when it leaves a log. */
  canStop?: true;
  hasLog?: true;
  lastRun?: {
    /** When it ended. */
    at: string;
    startedAt?: string;
    succeeded: boolean;
    /** Somebody has ended it early, so that it didn't succeed is no bad news. */
    stopped?: true;
    /** Why it failed, in words for people, where the driver can tell. */
    problem?: string;
  };
};

/** One difference between Git and what the servers run. */
export type ConfigChange = {
  /** Names exactly this change, so that nobody agrees to another. */
  id: string;
  /** "machine" is for its own settings, such as a share. The title then says what is done. */
  kind: "add" | "change" | "remove" | "machine";
  /** What changes, for example "Jellyfin on Home server", or "Add the user sam". */
  title: string;
  details?: string[];
  /** What stops for a moment, or can't be undone. */
  warning?: string;
  /** Unified diff text. */
  diff?: string;
  /** What speaks against it, in words for people. */
  problem?: string;
  /** Nobody can apply it here. It has to be changed on the machine, or in Git. */
  isOnlyShown?: true;
};

/** Where the config comes from, and what it holds that the servers don't have yet. */
export type ConfigSource = {
  id: string;
  name: string;
  /** The newest commit that SnakeDen has seen. */
  commit?: { id: string; message: string };
  /** When Git was last asked for news, as an ISO date, where the driver can tell. */
  checkedAt?: string;
  changes: ConfigChange[];
  /** Why the changes can't be known. */
  problem?: string;
  /** What a person has to do in Git or on the machine. Everything else can be applied without it. */
  open?: string[];
  /** Changes that the machine undoes at `until`, an ISO date, unless somebody keeps them. */
  trial?: { titles: string[]; until: string };
};

/** For example "ntfy" or "agent:<machine id>". */
export type ConnectionId = string;

/** The state of one system that SnakeDen reads from. */
export type Connection = {
  id: ConnectionId;
  /** A name for people, for example "Storage on Home server". */
  name: string;
  state: "connecting" | "connected" | "failed";
  /** When it last answered, as an ISO date. What it said then stays on screen. */
  answeredAt?: string;
  /**
   * A sentence for people, always set when the state is "failed". Next to "connected", something about the
   * connection needs a hand although it works.
   */
  problem?: string;
  /** Next to `problem` when it only doesn't answer: what to do if that lasts. */
  advice?: string;
  /** When its tokens end, for those that do. */
  tokens?: TokenEnd[];
  /** Only for a service that has a page of its own: what the den has it for. */
  purpose?: string;
  /** Set for the one that says whether its machine answers. */
  isMachine?: true;
};

/** Everything that the browser shows live. The den sends whole keys, but for `StateMessage.changed`. */
export type DenState = {
  connections: Connection[];
  machines: Machine[];
  apps: App[];
  bookmarks: Bookmark[];
  vms: Vm[];
  loads: MachineLoad[];
  pastLoads: PastLoad[];
  pools: Pool[];
  shares: Share[];
  snapshots: SnapshotSchedule[];
  backups: MachineBackups[];
  alerts: Alert[];
  automations: Automation[];
  configSources: ConfigSource[];
  /** Running operations and the most recent finished ones, newest first. */
  operations: Operation[];
  notifications: NotificationCount;
  profile: Profile;
  dens: Dens;
};

/** What a browser gets: first everything, and then the keys that have changed. */
export type StateMessage = Partial<DenState> & {
  /**
   * Only the machines whose entries have changed, for lists that change every few seconds. It never comes
   * together with the whole list.
   */
  changed?: Partial<Pick<DenState, "loads" | "pastLoads">>;
};

/** Which den this is, and what it knows about the other one. */
export type Dens =
  | {
      role: "main";
      home?: HomeDenState;
      /** The id of the machine that it runs on, once that is known. */
      ownMachine?: string;
    }
  | {
      role: "home";
      main: {
        url: string;
        answers: boolean;
        /** When it last answered, as an ISO date. Missing when it never has. */
        answeredAt?: string;
      };
    };

export type HomeDenState = {
  /** For example "https://home.den.example.com". */
  url: string;
  /** "<machine id>/<app name>" */
  appId: string;
  machineId: string;
  connected: boolean;
  /** ISO date */
  answeredAt?: string;
  /**
   * Set when it has to be added again: it has never answered, or the login of the main den has changed since
   * then.
   */
  addAgain?: "unanswered" | "login-changed";
  /** Whether its name leads anywhere. Missing while that isn't known. */
  isFound?: boolean;
  /** The ids of the machines that it can use. */
  machines: string[];
};

/** One group of tiles in the Home screen, in the order that they appear. */
export type HomeSection = { name: string; tiles: string[] };

/** The ID keeps the link in place when its name or address changes. */
export type HomeLink = { id: string; name: string; url: string };

/** The shared Home layout. Missing means revision 0, and `sections: null` resets it. */
export type HomeLayout = {
  revision: number;
  sections: HomeSection[] | null;
  /** Omit on a position-only save or a reset to preserve existing links. */
  links?: HomeLink[];
};

/** Who the den belongs to. It has one password, so there is one person. */
export type Profile = { name?: string; home?: HomeLayout };

/** The inbox itself is too long to send with every change, so a screen asks for its pages. */
export type NotificationCount = {
  unread: number;
  /** Goes up with every change to the inbox. A screen that shows it then asks again. */
  revision: number;
  /** Set while the disk of the den is full, so it can't save or send any news. */
  diskIsFull?: true;
};

export type TargetKind =
  | "app"
  | "vm"
  | "automation"
  | "config"
  | "machine"
  /**
   * `id` is that of a `BackupTarget`. With "/files" at the end, files come back from there, which can
   * happen while something else runs. A selection uses "<machine id>/settings/selection".
   */
  | "backup";

/** One change that SnakeDen made or is making. Every change goes through this. */
export type Operation = {
  id: string;
  action: string;
  /** In words, for example "Restart Jellyfin". */
  title: string;
  target: { kind: TargetKind; id: string; name: string };
  /** "stopped" is what somebody wanted, so it's no bad news. */
  status: "running" | "succeeded" | "failed" | "interrupted" | "stopped";
  steps: OperationStep[];
  startedAt: string;
  finishedAt?: string;
  /**
   * What failed and what to do about it, in words for people. While the operation runs, it says that
   * this takes too long.
   */
  problem?: string;
  /** Takes the place of the usual words when it failed only in part. */
  outcome?: string;
  /** The machine confirmed that it restored the app after an unsuccessful change. */
  appRecovered?: true;
  /** Nothing has changed yet. Whoever wants it anyway agrees to exactly this. */
  asks?: string;
  /** The time of the selected VM snapshot, even after the VM has a different disk. */
  vmCopyAt?: string;
  /** Which backup an app gets its data from, for whoever agrees to `asks`. */
  restores?: {
    target: string;
    backup: string;
    version: "now" | "then";
    /** The difference the machine reported and the owner accepted before restoring. */
    difference?: string;
    /** Date shown when you chose the backup, available before the list loads again. */
    at?: string;
  };
  /** What an update of Debian has changed. */
  packages?: {
    /** Without `from`, it's new. Without `to`, it's gone. The end can be missing. */
    changed: { name: string; from?: string; to?: string }[];
    /** All of them. */
    count: number;
  };
  /** A restart that also installs the selected system update. */
  installsUpdate?: true;
  /** Nobody has started it. The app is set to update by itself. */
  automatic?: true;
  /** What to do with a new app once it's there. */
  firstStep?: {
    text: string;
    /** Until somebody has done that, a stranger could get into the app. */
    isOpenUntilThen?: true;
  };
  /** The computer whose command line has asked for it. Missing for one from the app. */
  from?: string;
};

export type OperationStep = {
  title: string;
  status: "waiting" | "running" | "succeeded" | "failed" | "stopped";
  /** This step ends the den itself, so a den that starts again proves that it worked. */
  restartsDen?: true;
};

export type LogLine = {
  /** ISO date, where the source has one. */
  at?: string;
  service: string;
  stream: "stdout" | "stderr";
  text: string;
};
