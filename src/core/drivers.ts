import type {
  Alert,
  App,
  AppAction,
  Automation,
  Bookmark,
  ConfigSource,
  Connection,
  Level,
  Link,
  LogLine,
  Machine,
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
};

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
  changeApp(
    appId: string,
    action: AppAction,
    progress: Progress,
  ): Promise<void>;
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

export interface VmsDriver extends Driver {
  changeVm(vmId: string, action: VmAction, progress: Progress): Promise<void>;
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
