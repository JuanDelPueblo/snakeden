import type { Job, Mistake } from "../protocol.ts";
import type { About } from "../../config/plan.ts";
import { AgentProblem, type Step } from "../system.ts";

/** An error whose message is written for the person who uses SnakeDen. It never holds a secret. */
export class AppProblem extends AgentProblem {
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
  /** Whether the disk gets full while something is on it that is only kept in case somebody wants it. */
  canMakeSpace(): Promise<boolean>;
  /**
   * Removes old images and then old snapshots, the oldest first, until there is room again. What an app
   * runs, and what the last undo needs, always stays.
   */
  makeSpace(step: Step): Promise<{ snapshots: number; images: number }>;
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
  /**
   * It then stays stopped, also after a restart of the machine and after an update. An automation that
   * runs is ended.
   */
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
  /**
   * Puts other data in the place of the app's, for example from a backup, and starts the app with it. When
   * it doesn't work then, everything goes back. The data of now gets a snapshot first, so `undo` takes it
   * back too. When the app isn't deployed, it gets deployed with this data, and data that was there is
   * moved aside.
   */
  restoreData(
    app: string,
    input: {
      /**
       * A folder on the same file system. When this throws and the folder is still there, it still belongs
       * to whoever has called. Otherwise the engine has taken it over.
       */
      data: string;
      /** The version to run with it, from the main branch. Missing for the one that is deployed. */
      commit?: string;
    },
    step?: Step,
  ): Promise<AppResult>;
  /**
   * Runs an automation of the app, by the name of its Compose service or the id of its build, and waits
   * for its end. A build only does something when there is a new version. With `byItself`, it doesn't try
   * one again that went wrong a short time ago.
   */
  runJob(
    app: string,
    job: string,
    options?: { byItself?: boolean },
    step?: Step,
  ): Promise<AppResult>;
  /**
   * Ends an automation early. Resolves when it's over, also when none runs. A build ends too when a change
   * of the app needs its image, and then that change fails.
   */
  stopJob(app: string, job: string): Promise<void>;
  /** Whether an automation has to wait until a build of any app is done. */
  mustWait(job: string): boolean;
  /** Whether an app has a build that waits like that. Meanwhile, anything else can happen to the app. */
  isWaiting(app: string): boolean;
  /**
   * Asks the repos that automations wait for, and answers with those that have something new for one. With
   * `onlyFolders`, it asks nobody, and only looks at the folders of builds in what `check` has read.
   */
  findDue(options?: {
    onlyFolders?: boolean;
  }): Promise<{ app: string; job: string }[]>;
  /**
   * Asks the registries for newer versions of the images in Git. Without `again`, only about those that
   * nobody has asked about for some hours.
   */
  findNewer(options?: { again?: boolean }): Promise<NewerLook>;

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
   * restart of the system. After 15 minutes, unless something else is said, it gives up with an
   * `AppProblem`, and changes are allowed again.
   */
  hold(options?: { limitMs?: number }): Promise<() => void>;
}

export type AppAction =
  | "deploy"
  | "start"
  | "stop"
  | "restart"
  | "remove"
  | "undo"
  | "restore"
  | "job";

/**
 * The newest results, and the last run of each automation, however long ago it was. One that runs every
 * few minutes would otherwise push all others out.
 */
export function newestOf(history: AppResult[], count: number): AppResult[] {
  const seen = new Set<string>();
  return history.filter(({ action, job }, i) => {
    const isLastRun = action === "job" && job && !seen.has(job);
    if (isLastRun) seen.add(job);
    return i < count || isLastRun;
  });
}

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
  /** The last recovery report, so a restarted agent can finish the original request. */
  recovery?: { title: string } & NonNullable<Job["recovery"]>;
  /** The version that was installed, or should have been. */
  commit?: string;
  /** The Compose service of an automation, or the id of a build. */
  job?: string;
  /** Somebody has ended it early, so that it didn't succeed is no bad news. */
  stopped?: true;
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
  about: About;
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
  /** The newest version of each project that is built here. `isOld` when Git names a newer one all the same. */
  built?: {
    image: string;
    tag: string;
    commit: string;
    at: string;
    isOld?: boolean;
  }[];
  /** The automation whose image is being built, because a change of the app can't go on without it. */
  building?: { service: string; name: string };
  /** Images from folders of the app that run here in the place of those that Git names. */
  renewed?: { service: string; before: string; image: string }[];
  /** Versions that come after those that Git names. */
  newer?: NewerImage[];
  /** Why nobody has been able to look for them for a day. */
  newerProblem?: string;
  /** Why the repo that an automation waits for couldn't be asked. */
  jobProblems?: { job: string; text: string }[];
  /** Since when some of its automations are there. What was before is about another one. */
  jobsSince?: { job: string; at: string }[];
};

export type NewerImage = {
  /** The full image, as Git has it. */
  image: string;
  /** What to write in its place. */
  to: string;
  /** Without it, the step is surely a small one. */
  step?: "unsure" | "major";
  /** The versions behind a tag such as "latest", which stays the same. */
  names?: { from: string; to: string };
  /** Why a person has to decide, in a sentence. */
  why?: string;
  /** The tag of the highest version, when more major ones follow this one. */
  highest?: string;
  /** The address of the repo that the image comes from, as the one that runs says. */
  source?: string;
};

export type NewerLook = {
  /** Whether the reports say something else than before. */
  hasNews: boolean;
  /** One for each image that nobody could ask about. */
  problems: string[];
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
  /** The same with their places. */
  mistakes: Mistake[];
  /** This exact folder was tried here before and went wrong, or somebody has undone it. */
  failedBefore?: { at: string; message: string };
};

export type SnapshotReport = {
  id: string;
  /** ISO date */
  at: string;
  /** What came after it. */
  before: "deploy" | "undo" | "restore";
  /** The version that ran at that time. */
  commit: string;
  images: { service: string; image: string }[];
};

export type LogOptions = {
  service?: string;
  /** How many of the last lines of each service. 200, unless something else is said. */
  lines?: number;
  /** ISO date */
  since?: string;
  /** Those of the last version that failed here, or of the run of this automation now, else the last one. */
  of?: "failed" | { job: string };
};

export type AppLogLine = {
  /** ISO date */
  at?: string;
  service: string;
  stream: "stdout" | "stderr";
  text: string;
};
