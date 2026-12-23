import type { Database } from "bun:sqlite";
import { databaseProblem } from "../../core/database.ts";
import type { Den } from "../../core/den.ts";
import type { TopicEvent, TopicsDriver } from "../../core/drivers.ts";
import { hideInLog, logError } from "../../core/log.ts";
import type { NotificationCount } from "../../core/types.ts";
import { isPushService } from "./endpoint.ts";
import { Inbox } from "./inbox.ts";
import { Push, type SharedDevice } from "./push.ts";
import { Sources, topicSource } from "./sources.ts";
import { Topics } from "./topics.ts";
import {
  newVapidKeys,
  saveVapidKeys,
  type VapidKeys,
  vapidKeys,
} from "./vapid.ts";
import { Watcher } from "./watcher.ts";

const lookMs = 5000;
/** A disk that is almost full has space at one moment and none at the next. */
const spaceMs = 30_000;

/** What the home den needs to reach the same devices. */
export type SharedPush = {
  keys: VapidKeys;
  devices: SharedDevice[];
  muted: string[];
};

/** The inbox, the devices, and what fills and empties them. */
export class Notifications {
  readonly keys: VapidKeys;
  readonly inbox: Inbox;
  readonly push: Push;
  readonly sources: Sources;
  readonly topics: Topics;
  private count: NotificationCount = { unread: 0, revision: 0 };
  private tell = (count: NotificationCount) => {
    this.count = count;
  };
  /** When the disk was last found to be full. */
  private fullAt: number | undefined;

  private readonly folder: string;

  constructor(options: {
    database: Database;
    /** Where the key pair is kept. */
    folder: string;
    url: URL;
    /** Tests send to a push service of their own. */
    isPushService?: (endpoint: string) => boolean;
  }) {
    const { database, folder, url } = options;
    this.folder = folder;
    this.keys = vapidKeys(folder);
    hideInLog([this.keys.privateKey]);
    this.sources = new Sources(database);
    this.topics = new Topics(database, this.sources, () => this.inbox);
    this.push = new Push({
      database,
      inbox: () => this.inbox,
      keys: this.keys,
      contact:
        url.protocol === "https:" ? url.origin : "mailto:den@example.com",
      isPushService: options.isPushService ?? isPushService,
      reachesDevices: (source) => this.sources.reachesDevices(source),
    });
    this.inbox = new Inbox(database, {
      changed: (count) => this.tell(count),
      push: (entry, quiet) => {
        if (this.sources.reachesDevices(entry.source)) {
          this.push.enqueue(entry, quiet);
        }
      },
    });
  }

  /** For the home den. */
  export(): SharedPush {
    const { publicKey, privateKey } = this.keys;
    return {
      keys: { publicKey, privateKey },
      devices: this.push.export(),
      muted: this.sources.muted(),
    };
  }

  /**
   * For when somebody else may have the keys. Every browser is tied to them, so each has to subscribe
   * again. It does that when it hears about it, or at the latest when somebody opens the app there.
   */
  renewKeys(): void {
    const before = { ...this.keys };
    const next = newVapidKeys();
    saveVapidKeys(this.folder, next);
    hideInLog([next.privateKey]);
    Object.assign(this.keys, next);
    this.push
      .tellNewKey(before)
      .catch((error) => logError("Couldn't tell about the new key", error));
  }

  /** The other way round: this is the home den, and `shared` comes from the main one. */
  takeOver({ keys, devices, muted }: SharedPush): void {
    if (keys.privateKey !== this.keys.privateKey) {
      saveVapidKeys(this.folder, keys);
      // Whoever sends reads them from here.
      Object.assign(this.keys, keys);
    }
    this.push.replace(devices);
    for (const id of this.sources.muted()) this.sources.setPush(id, true);
    for (const id of muted) this.sources.setPush(id, false);
  }

  /** Sends what waits until `signal` aborts, and looks for news in the den's state unless told not to. */
  start(
    { state, operations }: Pick<Den, "state" | "operations">,
    signal: AbortSignal,
    {
      isWatching = true,
      messages,
    }: {
      isWatching?: boolean;
      /** The system with the topics, and what the settings of the den say about them. */
      messages?: { driver: TopicsDriver; topics: string[] };
    } = {},
  ): void {
    if (messages) this.topics.start(messages.driver, state, messages.topics);
    this.tell = (count) => {
      this.count = count;
      state.setNotifications({
        ...count,
        diskIsFull: this.fullAt === undefined ? undefined : true,
      });
    };
    this.tell(this.count);
    this.push.start(signal);

    const watcher = new Watcher(
      this.inbox,
      (targetId) =>
        operations.page({ targetId, targetKind: "automation" }).operations,
    );
    const timer = setInterval(() => {
      try {
        // Without news, nothing else would find out that there is space again.
        if (this.fullAt !== undefined) this.inbox.checkSaving();
        if (isWatching) watcher.look(state.read(), Date.now());
        // Someone can set the clock back in the meantime.
        const sinceFull = Math.abs(Date.now() - (this.fullAt ?? 0));
        if (sinceFull >= spaceMs) this.setFull(undefined);
      } catch (error) {
        logError("Couldn't look for news", error);
        if (databaseProblem(error)) this.setFull(Date.now());
      }
    }, lookMs);
    signal.addEventListener("abort", () => clearInterval(timer));
  }

  /** News can't be saved while the disk is full, so this goes to the screens and devices without it. */
  private setFull(at: number | undefined): void {
    const hasChanged = (this.fullAt === undefined) !== (at === undefined);
    this.fullAt = at;
    if (hasChanged) this.tell(this.count);
    if (at !== undefined && !this.sources.reachesDevices("critical")) return;
    this.push
      .tellFull(at !== undefined)
      .catch((error) => logError("Couldn't tell about the full disk", error));
  }

  /** Takes in what happened to a message on a topic. */
  receive(event: TopicEvent): void {
    const source = topicSource(event.topic);
    const key = `${source} ${event.id}`;
    if (event.kind === "deleted") return this.inbox.remove(key);
    if (event.kind === "read") return this.inbox.markKeyRead(key);

    const { at, title, text, tags, links, ...message } = event.message;
    this.inbox.save(
      {
        ...message,
        key,
        source,
        at: Date.parse(at),
        // Every ntfy app shows the topic when a message has no title.
        title: title ?? event.topic,
        text: text || undefined,
        tags: tags.length > 0 ? tags : undefined,
        links: links.length > 0 ? links : undefined,
      },
      event.old ? "none" : "loud",
      event.old,
    );
  }
}
