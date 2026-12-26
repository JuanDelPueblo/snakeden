import type { Database } from "bun:sqlite";
import {
  generateRequestDetails,
  type PushSubscription,
  type Urgency,
} from "web-push";
import { Problem } from "../../core/drivers.ts";
import { logError } from "../../core/log.ts";
import type { Level } from "../../core/types.ts";
import type { Entry, Inbox } from "./inbox.ts";
import { encode, pushMessage } from "./message.ts";
import {
  deviceId,
  fullDisk,
  type PushDevice,
  type PushMessage,
} from "./shared.ts";
import type { VapidKeys } from "./vapid.ts";

const second = 1000;
const hour = 60 * 60 * second;

/** How long a push service keeps a message for a device that is off. */
const keepMs: Record<Level, number> = {
  info: 24 * hour,
  warning: 24 * hour,
  critical: 72 * hour,
};
/** The last wait repeats until the message is too old. */
const retryMs = [10, 30, 60, 120, 300].map((seconds) => seconds * second);
const timeoutMs = 15 * second;
const atOnce = 8;

export type PushOptions = {
  database: Database;
  inbox: () => Inbox;
  keys: VapidKeys;
  /** Tells the push service whom to ask about these messages. "https:" or "mailto:" */
  contact: string;
  isPushService: (endpoint: string) => boolean;
  reachesDevices: (source: string) => boolean;
};

type DeviceRow = {
  id: string;
  name: string;
  push: number;
  /** Empty once the browser has given it up. */
  subscription: string;
  created_at: number;
  problem: string | null;
};

/** A device as it goes to the home den. */
export type SharedDevice = {
  id: string;
  name: string;
  push: number;
  subscription: string;
  addedAt: number;
};

type Job = {
  device_id: string;
  key: string;
  notification_id: number;
  quiet: number;
  queued_at: number;
  attempts: number;
};

type Outcome =
  | { kind: "sent" }
  /** The browser gave the subscription up. */
  | { kind: "gone" }
  | { kind: "later"; afterMs: number }
  | { kind: "refused"; reason: string };

/**
 * The devices, and the messages that wait for them. The queue is on disk, so a message survives a
 * restart and an internet outage. It holds only which entry to send: by the time a message goes out,
 * it says what the entry says then, and an entry that was read in the meantime isn't sent at all.
 */
export class Push {
  private timer: Timer | undefined;
  /** The devices that messages are on their way to. Each has its own turn, so a silent one delays no other. */
  private readonly sending = new Set<string>();
  private stopped = false;
  /** Jobs that were sent, but can't leave the queue yet because the disk is full. */
  private readonly sent = new Set<string>();
  /** The devices that heard about a full disk, which leaves no room for a queue. */
  private readonly toldFull = new Set<string>();
  private isTelling = false;

  constructor(private readonly options: PushOptions) {}

  start(signal: AbortSignal): void {
    signal.addEventListener("abort", () => {
      this.stopped = true;
      clearTimeout(this.timer);
    });
    this.wake();
  }

  enqueue(entry: Entry, quiet: boolean, now = Date.now()): void {
    // What still waits was never heard, so its sound isn't lost to a quiet change.
    this.database
      .query(
        `INSERT INTO push_queue
          (device_id, key, notification_id, quiet, queued_at, attempts, due_at)
        SELECT id, $key, $id, $quiet, $now, 0, $now FROM push_devices
          WHERE push = 1 AND subscription <> ''
        ON CONFLICT (device_id, key) DO UPDATE SET
          notification_id = excluded.notification_id,
          quiet = min(quiet, excluded.quiet),
          queued_at = excluded.queued_at,
          attempts = 0,
          due_at = excluded.due_at`,
      )
      .run({ key: entry.key, id: entry.id, quiet: Number(quiet), now });
    this.wake();
  }

  devices(): PushDevice[] {
    return this.database
      .query<DeviceRow, []>("SELECT * FROM push_devices ORDER BY created_at")
      .all()
      .map(toDevice);
  }

  /** The devices with what is needed to reach them. */
  export(): SharedDevice[] {
    return this.database
      .query<SharedDevice, []>(
        "SELECT id, name, push, subscription, created_at AS addedAt FROM push_devices ORDER BY id",
      )
      .all();
  }

  /** Where the push services are. */
  endpoints(): string[] {
    return this.export().flatMap(({ subscription }) =>
      subscription
        ? (JSON.parse(subscription) as PushSubscription).endpoint
        : [],
    );
  }

  /** Takes over the devices of the main den, and forgets all others. */
  replace(devices: SharedDevice[]): void {
    const wanted = new Set(devices.map(({ id }) => id));
    this.database.transaction(() => {
      for (const { id } of this.devices()) {
        if (!wanted.has(id)) this.remove(id);
      }
      for (const { id, name, push, subscription, addedAt } of devices) {
        this.database
          .query(
            `INSERT INTO push_devices (id, name, push, subscription, created_at) VALUES (?, ?, ?, ?, ?)
            ON CONFLICT (id) DO UPDATE SET name = excluded.name, push = excluded.push,
              subscription = excluded.subscription`,
          )
          .run(id, name, push, subscription, addedAt);
      }
    })();
  }

  /** Adds a browser, or refreshes one that is known. Its name and switch stay as they are. */
  async register(
    subscription: PushSubscription,
    name: string,
    replaces?: string,
    isRenewal = false,
  ): Promise<PushDevice> {
    if (!this.options.isPushService(subscription.endpoint)) {
      throw new Problem(
        "Notifications don't work with this browser. Use Chrome, Edge or Firefox.",
        400,
      );
    }
    try {
      this.request(subscription, "{}", 0, "normal");
    } catch {
      throw new Problem(
        "This browser sent something that can't be used. Reload the page and try again.",
        400,
      );
    }
    const id = await deviceId(subscription.endpoint);
    // Someone took this device out of the list, and only a person can bring it back.
    if (isRenewal && replaces && !this.find(id)) this.need(replaces);
    this.database.transaction(() => {
      if (replaces && replaces !== id) {
        if (this.find(id)) this.remove(replaces);
        for (const sql of [
          "UPDATE push_devices SET id = ? WHERE id = ?",
          "UPDATE push_queue SET device_id = ? WHERE device_id = ?",
        ]) {
          this.database.query(sql).run(id, replaces);
        }
      }
      this.database
        .query(
          `INSERT INTO push_devices (id, name, push, subscription, created_at)
          VALUES ($id, $name, 1, $subscription, $now)
          ON CONFLICT (id) DO UPDATE SET
            subscription = excluded.subscription, problem = NULL`,
        )
        .run({
          id,
          name,
          subscription: JSON.stringify(subscription),
          now: Date.now(),
        });
      // Messages may have waited for this.
      this.database
        .query("UPDATE push_queue SET due_at = ? WHERE device_id = ?")
        .run(Date.now(), id);
    })();
    this.wake();
    return toDevice(this.find(id)!);
  }

  change(id: string, change: { name?: string; push?: boolean }): PushDevice {
    this.need(id);
    this.database
      .query(
        `UPDATE push_devices
        SET name = coalesce($name, name), push = coalesce($push, push)
        WHERE id = $id`,
      )
      .run({
        id,
        name: change.name ?? null,
        push: change.push === undefined ? null : Number(change.push),
      });
    if (change.push === false) this.forgetQueue(id);
    return toDevice(this.need(id));
  }

  remove(id: string): void {
    this.database.query("DELETE FROM push_devices WHERE id = ?").run(id);
    this.forgetQueue(id);
  }

  /** Sends right away, past the queue and all switches, and throws when it doesn't work. */
  async test(id: string): Promise<void> {
    const device = this.need(id);
    const ended = new Problem(
      `${device.name} no longer accepts notifications. Turn them on again on that device.`,
      410,
    );
    if (device.subscription === "") throw ended;
    const outcome = await this.send(
      device,
      {
        title: "Test notification",
        body: `Notifications reach ${device.name}.`,
        level: "info",
        at: Date.now(),
        tag: "test",
        quiet: false,
        open: "/notifications",
        unread: this.options.inbox().unread(),
      },
      hour,
    );
    if (outcome.kind === "sent") {
      this.setProblem(id, null);
      return;
    }
    if (outcome.kind === "gone") {
      this.end(id);
      throw ended;
    }
    throw new Problem(
      outcome.kind === "refused"
        ? "The notification was refused. Remove the device and turn on notifications again there."
        : `Couldn't reach ${device.name}. Check the server's internet connection and try again.`,
    );
  }

  /**
   * Says that the disk is full, or that this is over, once to each device. It sends past the queue,
   * so call it again until every device was reached.
   */
  async tellFull(isFull: boolean): Promise<void> {
    if (this.isTelling || (!isFull && this.toldFull.size === 0)) return;
    this.isTelling = true;
    try {
      const devices = this.database
        .query<DeviceRow, []>(
          "SELECT * FROM push_devices WHERE push = 1 AND subscription <> ''",
        )
        .all()
        .filter(({ id }) => this.toldFull.has(id) !== isFull);
      const message: PushMessage = {
        title: isFull ? fullDisk.title : `Resolved: ${fullDisk.title}`,
        body: isFull ? fullDisk.text : undefined,
        level: "critical",
        at: Date.now(),
        tag: "full disk",
        quiet: !isFull,
        open: "/activity",
        unread: this.options.inbox().unread(),
      };
      await Promise.all(
        devices.map(async (device) => {
          const { kind } = await this.send(device, message, keepMs.critical);
          if (kind === "later") return;
          if (isFull) this.toldFull.add(device.id);
          else this.toldFull.delete(device.id);
        }),
      );
    } finally {
      this.isTelling = false;
    }
  }

  /** The last message with the old keys. What comes until a browser has the new one waits for it. */
  async tellNewKey(before: VapidKeys): Promise<void> {
    const devices = this.database
      .query<DeviceRow, []>(
        "SELECT * FROM push_devices WHERE subscription <> ''",
      )
      .all();
    for (const { id } of devices) this.setProblem(id, needsNewKey);
    const message: PushMessage = {
      title: "Open SnakeDen on this device",
      body: "Notifications have a new key. This device gets no more of them until you open the app.",
      level: "warning",
      at: Date.now(),
      tag: "new key",
      quiet: false,
      open: "/settings/notifications",
      unread: this.options.inbox().unread(),
      hasNewKey: true,
    };
    await Promise.all(
      devices
        .filter(({ push }) => push === 1)
        .map((device) => this.send(device, message, keepMs.warning, before)),
    );
  }

  private get database(): Database {
    return this.options.database;
  }

  private find(id: string): DeviceRow | null {
    return this.database
      .query<DeviceRow, [string]>("SELECT * FROM push_devices WHERE id = ?")
      .get(id);
  }

  private need(id: string): DeviceRow {
    const device = this.find(id);
    if (!device) {
      throw new Problem(
        "This device isn't in the list anymore. Reload the page.",
        404,
      );
    }
    return device;
  }

  /** Keeps the device in the list, or its owner would never learn that it hears nothing. */
  private end(id: string): void {
    this.database
      .query(
        "UPDATE push_devices SET subscription = '', problem = NULL WHERE id = ?",
      )
      .run(id);
    this.forgetQueue(id);
  }

  private forgetQueue(id: string): void {
    this.database.query("DELETE FROM push_queue WHERE device_id = ?").run(id);
  }

  private setProblem(id: string, problem: string | null): void {
    this.database
      .query("UPDATE push_devices SET problem = ? WHERE id = ?")
      .run(problem, id);
  }

  /** Sends what is due now and sets a timer for the rest. */
  private wake(): void {
    if (this.stopped) return;
    clearTimeout(this.timer);
    try {
      // No wait is longer than an hour, so a later time comes from a clock that was wrong.
      this.database
        .query(
          "UPDATE push_queue SET due_at = $now WHERE due_at > $now + $hour",
        )
        .run({ now: Date.now(), hour });
      const [next] = this.database
        .query<{ device_id: string; due_at: number }, []>(
          `SELECT device_id, min(due_at) AS due_at FROM push_queue
          GROUP BY device_id ORDER BY due_at`,
        )
        .all()
        .filter(({ device_id }) => !this.sending.has(device_id));
      if (!next) return;
      this.timer = setTimeout(
        () => {
          void this.sendDue(next.device_id);
          this.wake();
        },
        Math.max(0, next.due_at - Date.now()),
      );
    } catch (error) {
      // Another program can hold the database for a while.
      logError("Couldn't look for waiting notifications", error);
      this.timer = setTimeout(() => this.wake(), retryMs[0]);
    }
  }

  private async sendDue(device: string): Promise<void> {
    this.sending.add(device);
    try {
      const jobs = this.database
        .query<Job, [string, number, number]>(
          `SELECT * FROM push_queue WHERE device_id = ? AND due_at <= ?
          ORDER BY due_at LIMIT ?`,
        )
        .all(device, Date.now(), atOnce);
      const results = await Promise.allSettled(
        jobs.map((job) => this.work(job)),
      );
      for (const result of results) {
        if (result.status === "rejected") throw result.reason;
      }
    } catch (error) {
      logError("Couldn't send notifications", error);
      await Bun.sleep(retryMs[0]!);
    }
    this.sending.delete(device);
    this.wake();
  }

  private async work(job: Job): Promise<void> {
    const device = this.find(job.device_id);
    const entry = this.options.inbox().read(job.notification_id);
    // Something resolved is read too, but then the device must learn that it is over.
    const isNews =
      entry &&
      (!entry.read || entry.resolvedAt) &&
      this.options.reachesDevices(entry.source);
    const leftMs = entry ? job.queued_at + keepMs[entry.level] - Date.now() : 0;
    if (!device?.subscription || !isNews) return this.finish(job);
    if (leftMs <= 0) {
      this.setProblem(
        device.id,
        "The last notification didn't get through in time.",
      );
      return this.finish(job);
    }

    const message = pushMessage(
      entry,
      this.options.inbox().unread(),
      job.quiet === 1,
    );
    const name = `${job.device_id} ${job.queued_at} ${job.key}`;
    const outcome: Outcome = this.sent.has(name)
      ? { kind: "sent" }
      : await this.send(device, message, leftMs);
    // The database may be closed by now.
    if (this.stopped) return;
    switch (outcome.kind) {
      case "sent":
        this.sent.add(name);
        this.setProblem(device.id, null);
        this.finish(job);
        this.sent.delete(name);
        return;
      case "gone":
        return this.end(device.id);
      case "refused":
        if (device.problem === needsNewKey) {
          return this.putOff(job, retryMs.at(-1)!);
        }
        logError(
          `The push service refused a message for ${device.name}`,
          outcome.reason,
        );
        this.setProblem(device.id, refusedText);
        return this.finish(job);
      case "later": {
        const wait = retryMs[Math.min(job.attempts, retryMs.length - 1)]!;
        return this.putOff(job, Math.max(wait, outcome.afterMs));
      }
    }
  }

  private putOff({ device_id, key, queued_at }: Job, ms: number): void {
    this.database
      .query(
        `UPDATE push_queue SET attempts = attempts + 1, due_at = $due
        WHERE device_id = $device AND key = $key AND queued_at = $queued`,
      )
      .run({
        ...{ due: Date.now() + ms, device: device_id },
        ...{ key, queued: queued_at },
      });
  }

  /** Takes a job out, unless a newer message has taken its place while it was being sent. */
  private finish({ device_id, key, queued_at }: Job): void {
    this.database
      .query(
        "DELETE FROM push_queue WHERE device_id = ? AND key = ? AND queued_at = ?",
      )
      .run(device_id, key, queued_at);
  }

  private async send(
    device: DeviceRow,
    message: PushMessage,
    ttlMs: number,
    keys?: VapidKeys,
  ): Promise<Outcome> {
    const { endpoint, ...request } = this.request(
      JSON.parse(device.subscription) as PushSubscription,
      encode(message),
      ttlMs,
      urgencyOf(message),
      message.tag,
      keys,
    );
    let response: Response;
    try {
      response = await fetch(endpoint, {
        ...request,
        method: "POST",
        // Push services don't redirect, and following one could lead into the home network.
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return { kind: "later", afterMs: 0 };
    }
    const { ok, status } = response;
    if (ok) {
      await response.body?.cancel();
      return { kind: "sent" };
    }
    if (status === 404 || status === 410) return { kind: "gone" };
    if (status === 408 || status === 429 || status >= 500) {
      return { kind: "later", afterMs: retryAfter(response) };
    }
    const reason = (await response.text().catch(() => "")).slice(0, 300);
    return { kind: "refused", reason: `${status} ${reason}` };
  }

  private request(
    subscription: PushSubscription,
    payload: string,
    ttlMs: number,
    urgency: Urgency,
    tag?: string,
    keys = this.options.keys,
  ): {
    endpoint: string;
    headers: Record<string, string>;
    body: Buffer<ArrayBuffer>;
  } {
    const { contact } = this.options;
    const { endpoint, headers, body } = generateRequestDetails(
      subscription,
      payload,
      {
        vapidDetails: { subject: contact, ...keys },
        TTL: Math.ceil(ttlMs / second),
        urgency,
        // At most 32 characters from this alphabet. The service drops a waiting message with the same topic.
        topic: tag && topicOf(tag),
      },
    );
    return {
      endpoint,
      headers: Object.fromEntries(
        Object.entries(headers).map(([name, value]) => [name, String(value)]),
      ),
      body: body as Buffer<ArrayBuffer>,
    };
  }
}

/** "high" wakes a sleeping phone. */
function urgencyOf({ level, quiet }: PushMessage): Urgency {
  if (level !== "info") return quiet ? "normal" : "high";
  return quiet ? "low" : "normal";
}

const needsNewKey = "Open SnakeDen on this device to get notifications again.";
const refusedText =
  "The last notification was refused. Remove this device and turn on notifications again there.";

function topicOf(tag: string): string {
  return new Bun.CryptoHasher("sha256")
    .update(tag)
    .digest("base64url")
    .slice(0, 32);
}

function retryAfter(response: Response): number {
  const seconds = Number(response.headers.get("retry-after"));
  // Longer than this is a mistake or a date, which none of the services send.
  return seconds > 0 && seconds * second <= hour ? seconds * second : 0;
}

function toDevice(row: DeviceRow): PushDevice {
  return {
    id: row.id,
    name: row.name,
    push: row.push === 1,
    addedAt: new Date(row.created_at).toISOString(),
    problem: row.problem ?? undefined,
    ended: row.subscription === "" || undefined,
  };
}
