import { HelperProblem, type Step } from "../system.ts";

/** An error whose message is written for the person who uses SnakeDen. It never holds a secret. */
export class AppProblem extends HelperProblem {
  override name = "AppProblem";
}

/**
 * Runs the apps of this machine, each one a Compose project from its folder in the config repo. Every
 * change is refused with an `AppProblem` while another one for the same app isn't over, and also throws
 * one when it failed. Then the app is as it was before, unless the message says otherwise.
 *
 * Only one process may have an engine, because it keeps in memory what is busy.
 */
export interface AppEngine {
  /**
   * Finishes or takes back what was interrupted, and stops apps whose mount points are missing. To call
   * once at the start, before anything else. It answers with what it did.
   */
  recover(): Promise<AppResult[]>;

  /** Every app that is deployed here or that Git has for this machine. Doesn't ask Git. */
  list(): Promise<AppReport[]>;
  /** Gets what Git has now, and then does the same as `list`. */
  check(): Promise<AppReport[]>;
  /** What each running app needs in this moment. */
  usage(): Promise<Record<string, AppUsage>>;
  /**
   * Tells the new list each time something in it has changed, a second later at the most, until
   * `signal` ends it. It also starts apps whose mount points are back, and measures their data.
   */
  watch(tell: (apps: AppReport[]) => void, signal: AbortSignal): Promise<void>;

  /** Installs what the app's folder holds at a commit of the main branch, or updates to it. */
  deploy(
    app: string,
    commit: string,
    options?: {
      /** The id of the `changes` that somebody has agreed to. Others are refused. */
      seen?: string;
      /** Nobody has asked for it, so a version that has failed here before is refused. */
      byItself?: boolean;
    },
    step?: Step,
  ): Promise<AppResult>;
  start(app: string, step?: Step): Promise<AppResult>;
  /** It then stays stopped, also after a restart of the machine and after an update. */
  stop(app: string, step?: Step): Promise<AppResult>;
  restart(app: string, step?: Step): Promise<AppResult>;
  /** With `keepData`, its data is moved aside, and the result says where. */
  remove(
    app: string,
    options: { keepData: boolean },
    step?: Step,
  ): Promise<AppResult>;
  /**
   * Puts the data and the version of the app back to one of its snapshots. The state of now gets a
   * snapshot first, so this can be undone too.
   */
  undo(app: string, snapshot: string, step?: Step): Promise<AppResult>;
  /** Runs an automation of the app, by the name of its Compose service, and waits for its end. */
  runJob(app: string, service: string, step?: Step): Promise<AppResult>;

  logs(app: string, options?: LogOptions): Promise<AppLogLine[]>;
  /** Sends new lines as they come, until `signal` ends it. */
  followLogs(
    app: string,
    options: Pick<LogOptions, "service">,
    tell: (lines: AppLogLine[]) => void,
    signal: AbortSignal,
  ): Promise<void>;

  /**
   * Waits for the changes that run, and refuses new ones until the answer is called. For an update or a
   * restart of the system.
   */
  hold(): Promise<() => void>;
}

export type AppAction =
  "deploy" | "start" | "stop" | "restart" | "remove" | "undo" | "job";

/** How a change ended. The machine remembers the last ones of each app. */
export type AppResult = {
  id: string;
  app: string;
  action: AppAction;
  /** ISO dates */
  startedAt: string;
  endedAt: string;
  succeeded: boolean;
  /** Why it failed, and how the app is now. In a success, what else there is to know. */
  message?: string;
  /** What was being done when it failed, for example "Downloading images". */
  step?: string;
  /** The version that was installed, or should have been. */
  commit?: string;
  /** The Compose service of an automation. */
  job?: string;
  /** The snapshot from before the change, which `undo` takes. */
  snapshot?: string;
};

export type RunState =
  | "running"
  | "starting"
  | "stopped"
  /** Some services run and others don't. */
  | "partial"
  /** Running, but its own health check fails. */
  | "unhealthy"
  /** Git has it, but it was never deployed here. */
  | "missing"
  | "unknown";

export type AppReport = {
  /** The name of its folder and of its Compose project. */
  id: string;
  /** What the app's files say about it, as deployed, else as in Git. */
  about: AppAbout;
  state: RunState;
  services: ServiceReport[];
  /** Missing when it isn't deployed. */
  deployed?: { commit: string; folder: string; at: string };
  /** Somebody has stopped it, so it isn't meant to run. */
  stopped?: true;
  /** A change that runs now. */
  busy?: { action: AppAction; step: string; startedAt: string };
  /** Something that needs a person, such as a missing mount point or a change that couldn't be taken back. */
  problem?: string;
  /** What Git has that isn't deployed. */
  changes?: AppChanges;
  /** Git doesn't have it any more. It runs until somebody removes it. */
  goneFromGit?: true;
  /**
   * The paths of the files in its folder in Git, or in the deployed folder when Git doesn't have it any
   * more. Sorted, and 200 at the most.
   */
  files: string[];
  /** Newest first. */
  snapshots: SnapshotReport[];
  /** How much space its data takes. It can be a day old. */
  data?: { bytes: number; measuredAt: string };
  /** Newest first. */
  history: AppResult[];
};

export type ServiceReport = {
  name: string;
  /** "once" is for one that ends by itself, and "job" for one that only runs when somebody asks. */
  role: "service" | "once" | "job";
  image: string;
  /** The version that the image says it has, else its tag. */
  version?: string;
  state: "running" | "starting" | "stopped" | "unhealthy" | "failed" | "done";
  /** ISO date, while it runs. */
  startedAt?: string;
};

/** The difference between the deployed folder of an app and the one in Git. */
export type AppChanges = {
  /** Names exactly this difference, so that nobody agrees to another one. */
  id: string;
  /** The newest commit of the main branch. `deploy` takes it. */
  commit: string;
  /** Names what the folder holds, whichever commit it comes from. */
  folder: string;
  files: {
    path: string;
    kind: "added" | "changed" | "removed";
    /** A unified diff. Missing when the file is encrypted, no text, or too long to read. */
    diff?: string;
  }[];
  /** Services whose image differs. `from` is missing for a new one, `to` for one that goes away. */
  images: { service: string; from?: string; to?: string }[];
  /** Why it can't be deployed as it is. Empty when nothing speaks against it. */
  problems: string[];
  /** This exact folder was tried here before and went wrong, or somebody has undone it. */
  failedBefore?: { at: string; message: string };
};

export type SnapshotReport = {
  id: string;
  /** ISO date */
  at: string;
  /** What came after it. */
  before: "deploy" | "undo";
  /** The version that ran at that time. */
  commit: string;
  images: { service: string; image: string }[];
};

export type AppUsage = {
  /** How many cores it keeps busy, for example 0.5. Missing at the first look. */
  cores?: number;
  memoryBytes: number;
};

export type LogOptions = {
  service?: string;
  /** How many of the last lines of each service. 200, unless something else is said. */
  lines?: number;
  /** ISO date */
  since?: string;
  /** Those of the last version that failed here, or of the last run of this automation. */
  of?: "failed" | { job: string };
};

export type AppLogLine = {
  /** ISO date */
  at?: string;
  service: string;
  stream: "stdout" | "stderr";
  text: string;
};

/** What the files of an app say that Compose doesn't know. */
export type AppPlan = {
  about: AppAbout;
  /** Why it must not be deployed, in words for people. */
  problems: string[];
  /** Mount points without which it must not start. */
  needs: string[];
  /** What the firewall lets in: the ports that the containers listen on. */
  ports: { from: number; to: number; protocol: "tcp" | "udp" }[];
  /** Where Traefik must reach it when it is healthy, and which server Traefik asks then. */
  addresses: { host: string; path: string; server?: string }[];
  /** Who owns a file from secrets/. Root, for one that isn't here. */
  secretOwners: Record<string, { user: number; group: number }>;
  /** Who owns new folders in its data and cache. Without one, that's who its containers run as. */
  owner?: { user: number; group: number };
};

/** What the files say about the app for people and for the den. */
export type AppAbout = {
  name: string;
  description?: string;
  /** The address of a picture. */
  icon?: string;
  group?: string;
  links: { label: string; url: string }[];
  /** Whether a new version waits for a person. */
  updates: "ask" | "auto";
  jobs: { name: string; service: string; schedule?: string }[];
};

/** Reads and checks the files of one app. The engine gets it from outside, and it must not throw. */
export type ReadApp = (input: {
  app: string;
  machine: string;
  /** The text of each file in its folder, by its path there. */
  files: ReadonlyMap<string, string>;
  /** Of the same commit, when the repo has them. */
  machineToml?: string;
  sopsYaml?: string;
}) => AppPlan;
