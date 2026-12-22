/**
 * The words that SnakeDen uses for everything it shows. Drivers translate vendor replies into these
 * types, and nothing outside a driver knows about Komodo, TrueNAS or ntfy.
 */

/** What a machine can do. Screens check for these, never for a vendor or operating system. */
export type Capability =
  | "apps"
  | "storage"
  | "vms"
  /** New apps can be installed there. */
  | "installs";

export type Machine = {
  /** Made from the name in the machine list, for example "home-server". */
  id: string;
  name: string;
  /** Null until the first answer arrives. */
  online: boolean | null;
  capabilities: Capability[];
  // What follows stays as it was when a machine goes offline.
  /** From 0 to 1. */
  cpuUse?: number;
  memory?: Usage;
  /** The disks that Komodo can see, the one with the apps first. */
  disks?: { name: string; usage: Usage }[];
  /** When the machine started, as an ISO date. */
  startedAt?: string;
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

/** One Compose project on one machine, whether Komodo calls it a stack, a deployment or a swarm. */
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
   * New versions that were proposed in Git, the next one to accept first. "update" accepts one without a
   * problem. When all of them have one, it does what it always does for an app without any.
   */
  updates?: AppUpdate[];
  /** Only next to `updates`: what else Git has for this app. Every update installs it too. */
  otherChanges?: OtherChanges;
  /**
   * Its settings are in files in Git that the den can change. New settings also install whatever else
   * Git has for the app.
   */
  settingsInGit?: { otherChanges?: OtherChanges };
  /** The actions that make sense for this app. SnakeDen never offers to stop what it depends on. */
  actions: AppAction[];
  /** How much space the app's data takes, where the machine can tell. */
  dataBytes?: number;
  /** The last update that can be taken back. */
  undo?: AppUndo;
  /**
   * Versions that Git has although someone went back from them, whether or not the app runs them by now.
   * Only those that `updates` doesn't show, for example because somebody merged one on GitHub.
   */
  blocked?: { service: string; version: string }[];
  /** It is made from files in Git that belong to nothing else, so it can be removed here. */
  removable?: true;
  /** What to do first after its install. It stays until someone says that it's done. */
  firstStep?: string;
  /** Until that is done, strangers could get in. */
  firstStepIsImportant?: true;
};

export type AppUndo = {
  id: string;
  /** The version that comes back, for example "10.11.4". With several parts, each has its name before it. */
  version: string;
  /** The version that it replaces and that nothing installs again. */
  from: string;
  /** When the update began, as an ISO date. */
  at: string;
  /** The app's data becomes what it was then. Otherwise it stays as it is. */
  restoresData: boolean;
  /** Folders that the app can write to and that stay as they are, such as its photos. */
  leaves?: string[];
  /** It was tried and stopped in the middle, so the app may be stopped. */
  unfinished?: true;
};

/** What the den made for an app that isn't there, or isn't ready. */
export type Install = {
  /** The id that the app has or will have. */
  id: string;
  machineId: string;
  name: string;
  /** A full address of an image. */
  icon?: string;
  /**
   * "installing" while an operation works on it, "unfinished" when that stopped in the middle, "removing"
   * when a removal did, and "kept" when the app was removed and its data wasn't.
   */
  state: "installing" | "unfinished" | "removing" | "kept";
  /** The entry of the catalog that it was made from. Missing for a Compose file of one's own. */
  template?: string;
  /** Passwords that someone chose and that have to be typed again before the install can go on. */
  needs?: { id: string; label: string }[];
  /** What exists by now and would stay without the app. */
  has: ("data" | "secrets" | "files" | "app")[];
  dataBytes?: number;
  /** ISO date */
  since: string;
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
  /** Where to look at it on the site that proposed it. */
  url: string;
  /** Usually one. Images that belong together can move together. */
  changes: { service: string; from: string; to: string }[];
  /** The first number of a version goes up, so the app may work differently afterwards. */
  major: boolean;
  hasNotes: boolean;
  /** Git has it already, but the app doesn't run it. Updating then only does the rest. */
  accepted?: true;
  /** It is a change of settings that was made here. `changes` is empty and `accepted` is set then. */
  settings?: true;
  /** Why it can't be accepted now, in words for people. */
  problem?: string;
  /** Set when the problem is only that something hasn't finished. */
  waiting?: true;
  /** Someone went back from this version, which is its problem. */
  blocked?: true;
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
  actions: VmAction[];
};
export type VmAction = "start" | "stop" | "restart";

export type Pool = {
  /** "<machine id>/<pool name>" */
  id: string;
  machineId: string;
  name: string;
  condition: "healthy" | "degraded" | "failed" | "unknown";
  /** What is wrong, set when the condition isn't healthy. A title that also makes sense on other pages. */
  problem?: string;
  /** What to do about it. */
  advice?: string;
  usage: Usage;
  /** How many more disks can fail from now on without losing data. */
  toleratesFailures: number;
  disks: Disk[];
  /** The last full check for damaged data, as an ISO date. */
  checkedAt?: string;
  /**
   * What takes the space, largest first. Nothing counts twice. A storage driver doesn't know which apps
   * exist, so it makes `appId` from the machine and the folder name. The den removes an `appId` that no
   * app has, and uses the others for the app's `dataBytes`.
   */
  contents: { label: string; bytes: number; appId?: string }[];
};

export type Disk = {
  name: string;
  model?: string;
  sizeBytes: number;
  kind: "hdd" | "ssd" | "unknown";
  condition: "healthy" | "failed" | "unknown";
  temperatureC?: number;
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
  /** Set when it says that the whole machine doesn't answer. */
  offline?: true;
  /** Set when it is about pools, disks or backups. */
  isAboutStorage?: boolean;
  source: ConnectionId;
  level: Level;
  title: string;
  text?: string;
  /** ISO date */
  since: string;
};

/** Something that can be run on demand or on a schedule. Komodo splits these into procedures and actions. */
export type Automation = {
  id: string;
  name: string;
  description?: string;
  running: boolean;
  /** A schedule in words, for example "Every day at 04:00". */
  schedule?: string;
  nextRunAt?: string;
  lastRun?: {
    at: string;
    succeeded: boolean;
    /** Why it failed, in words for people, where the driver can tell. */
    problem?: string;
  };
  /** Set when a run can stop, restart or delete something, as far as the driver can tell. */
  disruptive?: boolean;
};

/** One difference between Git and what the servers run. */
export type ConfigChange = {
  id: string;
  kind: "add" | "change" | "remove";
  /** What changes, for example "Jellyfin on Home server". */
  title: string;
  /** Unified diff text. */
  diff?: string;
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
  problem?: string;
};

/** "komodo", "ntfy" or "truenas:<machine id>" */
export type ConnectionId = string;

/** The state of one system that SnakeDen reads from. */
export type Connection = {
  id: ConnectionId;
  /** A name for people, for example "Storage on Home server". */
  name: string;
  state: "connecting" | "connected" | "failed";
  /** When it last answered, as an ISO date. What it said then stays on screen. */
  answeredAt?: string;
  /** A sentence for people, set when the state is "failed". */
  problem?: string;
};

/** Everything that the browser shows live. The den sends whole keys, never parts of them. */
export type DenState = {
  connections: Connection[];
  machines: Machine[];
  apps: App[];
  /** What isn't an app yet, or not anymore. */
  installs: Install[];
  bookmarks: Bookmark[];
  vms: Vm[];
  pools: Pool[];
  alerts: Alert[];
  automations: Automation[];
  configSources: ConfigSource[];
  /** Running operations and the most recent finished ones, newest first. */
  operations: Operation[];
  notifications: NotificationCount;
  profile: Profile;
};

/** Who the den belongs to. It has one password, so there is one person. */
export type Profile = { name?: string };

/** The inbox itself is too long to send with every change, so a screen asks for its pages. */
export type NotificationCount = {
  unread: number;
  /** Goes up with every change to the inbox. A screen that shows it then asks again. */
  revision: number;
};

export type TargetKind = "app" | "vm" | "automation" | "config";

/** One change that SnakeDen made or is making. Every change goes through this. */
export type Operation = {
  id: string;
  action: string;
  /** In words, for example "Restart Jellyfin". */
  title: string;
  target: { kind: TargetKind; id: string; name: string };
  status: "running" | "succeeded" | "failed" | "interrupted";
  steps: OperationStep[];
  startedAt: string;
  finishedAt?: string;
  /**
   * What failed and what to do about it, in words for people. While the operation runs, it says that
   * this takes too long.
   */
  problem?: string;
};

export type OperationStep = {
  title: string;
  status: "waiting" | "running" | "succeeded" | "failed";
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
