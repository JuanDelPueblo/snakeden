import type { Database } from "bun:sqlite";
import type { Den } from "../../core/den.ts";
import type { TopicEvent } from "../../core/drivers.ts";
import { hideInLog, logError } from "../../core/log.ts";
import type { NotificationCount } from "../../core/types.ts";
import { isPushService } from "./endpoint.ts";
import { Inbox } from "./inbox.ts";
import { Push } from "./push.ts";
import { Sources, topicSource } from "./sources.ts";
import { type VapidKeys, vapidKeys } from "./vapid.ts";
import { Watcher } from "./watcher.ts";

const lookMs = 5000;

/** The inbox, the devices, and what fills and empties them. */
export class Notifications {
  readonly keys: VapidKeys;
  readonly inbox: Inbox;
  readonly push: Push;
  readonly sources: Sources;
  private count: NotificationCount = { unread: 0, revision: 0 };
  private tell = (count: NotificationCount) => {
    this.count = count;
  };

  constructor(options: {
    database: Database;
    /** Where the key pair is kept. */
    folder: string;
    url: URL;
    /** Tests send to a push service of their own. */
    isPushService?: (endpoint: string) => boolean;
  }) {
    const { database, folder, url } = options;
    this.keys = vapidKeys(folder);
    hideInLog([this.keys.privateKey]);
    this.sources = new Sources(database);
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

  /** Watches the den's state and sends what waits, until `signal` aborts. */
  start(
    { state, operations }: Den,
    topics: string[],
    signal: AbortSignal,
  ): void {
    this.sources.addTopics(topics);
    this.tell = (count) => state.setNotifications(count);
    this.tell(this.count);
    this.push.start(signal);

    const watcher = new Watcher(
      this.inbox,
      (targetId) =>
        operations.page({ targetId, targetKind: "automation" }).operations,
    );
    const timer = setInterval(() => {
      try {
        watcher.look(state.read(), Date.now());
      } catch (error) {
        logError("Couldn't look for news", error);
      }
    }, lookMs);
    signal.addEventListener("abort", () => clearInterval(timer));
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
