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
  /** The files in Git that each app is made from, as `gitFile` writes them. Only for apps that have some. */
  appFiles?: { appId: string; files: string[]; undeployed?: Undeployed }[];
  /** Versions that wait in Git. The den finds the app of each one through the files that it changes. */
  updates?: ProposedUpdate[];
};

/**
 * How the files of an app in Git differ from those that it was last started from. Only set when the
 * system knows both.
 */
export type Undeployed = OtherChanges & {
  /** When only versions differ: the image that each of these services gets. */
  images?: Record<string, string>;
};

/** What a driver knows about a new version. The last two entries stay in the den. */
export type ProposedUpdate = AppUpdate & {
  /** Every file that it changes, as `gitFile` writes them. */
  files: string[];
  /** The full image of each service that it changes, as it is afterwards. */
  images: Record<string, string>;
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
}

/** What an update needs to know about a version that waits in Git. */
export type NewVersion = Pick<ProposedUpdate, "files" | "images"> & {
  /**
   * Puts it into Git, unless it is there already. The driver calls this only when nothing on its own
   * side stands in the way anymore, because it can't be called back.
   */
  accept: () => Promise<void>;
  /** The id of the `Undeployed` that the person knew of. The driver refuses when there is more by now. */
  undeployed?: string;
  /** Called when the app runs it. */
  arrived: () => void;
};

/** Finds new versions that were proposed in Git, and accepts them. */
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
}

export interface VmsDriver extends Driver {
  changeVm(vmId: string, action: VmAction, progress: Progress): Promise<void>;
}

/** What an update answers when Git has more for an app than the person saw. */
export function moreChanges(name: string): Problem {
  return new Problem(
    `Git has other changes for ${name} by now. Look at them and update again.`,
    409,
  );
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
