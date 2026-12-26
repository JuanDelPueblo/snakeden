import type { Database } from "bun:sqlite";
import type { Level, NotificationCount } from "../../core/types.ts";
import type { Notification, NotificationPage } from "./shared.ts";

/** What an entry says. */
export type Content = Omit<
  Notification,
  "id" | "source" | "at" | "read" | "resolvedAt"
> & {
  /** What a device shows when it's over. Without one, that is the title behind "Resolved". */
  endTitle?: string;
  /** Its sender doesn't want a sound. */
  silent?: boolean;
  /** It is about a change that still runs, whose end is news of its own. */
  isOngoing?: boolean;
  /** No device heard about it, so none needs to hear that it is over. */
  isUntold?: boolean;
};

export type NewEntry = Content & {
  /** Names the event. News about the same event changes its entry instead of adding one. */
  key: string;
  source: string;
  /** In milliseconds, like every time in this folder that isn't an ISO date. */
  at: number;
};

export type Entry = Notification &
  Pick<NewEntry, "key" | "endTitle" | "silent" | "isOngoing" | "isUntold"> & {
    dismissed: boolean;
  };

/** Whether the devices hear about a change, and with a sound or without one. */
export type Push = "loud" | "quiet" | "none";

/** Entries of these sources describe something that lasts until it is resolved. */
export const problemSources = ["critical", "alerts", "machines"];

type Row = {
  id: number;
  key: string;
  source: string;
  at: number;
  read: number;
  dismissed: number;
  resolved_at: number | null;
  content: string;
};

const pageSize = 50;
/** Activity retains at least this many messages. Undismissed messages and open problems last longer. */
export const mostEntries = 2000;

const isOpenProblem = `resolved_at IS NULL AND source IN (${problemSources.map((source) => `'${source}'`).join(", ")})`;

/** Everything that the den told people about, in SQLite. */
export class Inbox {
  // A number from before a restart must never look like a new one.
  private revision = Date.now();

  constructor(
    private readonly database: Database,
    private readonly listener: {
      changed: (count: NotificationCount) => void;
      push: (entry: Entry, quiet: boolean) => void;
    },
  ) {
    this.changed();
  }

  /** When the newest entry of a source happened. */
  newestOf(source: string): number | undefined {
    return (
      this.database
        .query<{ at: number | null }, [string]>(
          "SELECT max(at) AS at FROM notifications WHERE source = ?",
        )
        .get(source)?.at ?? undefined
    );
  }

  /**
   * Changes the entry of the same event, or adds one if there is none or its problem was resolved.
   * News is unread. A change that isn't worth a push leaves that as it was.
   */
  save(entry: NewEntry, push: Push, read?: boolean): void {
    // Together, or a full disk could keep an entry whose push was never queued.
    this.database.transaction(() => this.saveAndPush(entry, push, read))();
  }

  private saveAndPush(entry: NewEntry, push: Push, read?: boolean): void {
    const { key, source, at, ...content } = entry;
    const before = this.find(key);
    const isChange = before !== undefined && !before.resolvedAt;
    read ??= push === "none" && isChange && before.read;
    const dismissed = push === "none" && isChange && before.dismissed;
    let id = before?.id;
    const values = {
      key,
      source,
      at,
      read: Number(read),
      dismissed: Number(dismissed),
      content: JSON.stringify(content),
    };
    if (isChange) {
      this.database
        .query(
          `UPDATE notifications
          SET source = $source, at = $at, read = $read, dismissed = $dismissed,
            content = $content
          WHERE id = $id AND key = $key`,
        )
        .run({ ...values, id: before.id });
    } else {
      const { lastInsertRowid } = this.database
        .query(
          `INSERT INTO notifications (key, source, at, read, dismissed, content)
          VALUES ($key, $source, $at, $read, $dismissed, $content)`,
        )
        .run(values);
      id = Number(lastInsertRowid);
      this.database
        .query(
          // Late replays outside the history window must not generate fresh alerts.
          // Messages already in the Inbox remain until someone dismisses them.
          `DELETE FROM notifications
            WHERE (dismissed = 1 OR id = ?) AND NOT (${isOpenProblem})
            AND (at, id) < (
              SELECT at, id FROM notifications ORDER BY at DESC, id DESC LIMIT 1 OFFSET ?
            )`,
        )
        .run(id, mostEntries - 1);
    }
    this.pushAndTell(id!, push);
  }

  /** Marks a problem as over and read. */
  resolve(
    key: string,
    at: number,
    push: Push,
    change?: Partial<Content>,
  ): void {
    const entry = this.find(key);
    if (!entry || entry.resolvedAt) return;
    this.database.transaction(() => {
      this.database
        .query(
          `UPDATE notifications SET resolved_at = $at, read = 1,
            content = json_patch(content, $change)
          WHERE id = $id`,
        )
        .run({ at, id: entry.id, change: JSON.stringify(change ?? {}) });
      this.pushAndTell(entry.id, push);
    })();
  }

  /** Throws when nothing can be saved now. */
  checkSaving(): void {
    this.database.transaction(() => {
      // SQLite writes what was touched, also when nothing has changed in the end.
      this.database.run("INSERT INTO muted_sources (id) VALUES ('')");
      this.database.run("DELETE FROM muted_sources WHERE id = ''");
    })();
  }

  remove(key: string): void {
    this.write("DELETE FROM notifications WHERE key = ?", key);
  }

  markRead(ids: number[]): void {
    this.write(
      "UPDATE notifications SET read = 1 WHERE read = 0 AND id IN (SELECT value FROM json_each(?))",
      JSON.stringify(ids),
    );
  }

  markKeyRead(key: string): void {
    this.write(
      "UPDATE notifications SET read = 1 WHERE read = 0 AND key = ?",
      key,
    );
  }

  markAllRead(source?: string): void {
    this.write(
      "UPDATE notifications SET read = 1 WHERE read = 0 AND (?1 IS NULL OR source = ?1)",
      source ?? null,
    );
  }

  dismiss(id: number): void {
    this.write(
      `UPDATE notifications SET dismissed = 1, read = 1
      WHERE id = ? AND (dismissed = 0 OR read = 0)`,
      id,
    );
  }

  clear(): void {
    this.write(
      "UPDATE notifications SET dismissed = 1, read = 1 WHERE dismissed = 0 OR read = 0",
    );
  }

  /** The newest entry about an event. */
  find(key: string): Entry | undefined {
    const row = this.database
      .query<Row, [string]>(
        "SELECT * FROM notifications WHERE key = ? ORDER BY id DESC LIMIT 1",
      )
      .get(key);
    return row ? toEntry(row) : undefined;
  }

  /** When the last problem with this key was over, in milliseconds. */
  lastEnd(key: string): number | undefined {
    const row = this.database
      .query<{ end: number | null }, [string]>(
        "SELECT max(resolved_at) AS end FROM notifications WHERE key = ?",
      )
      .get(key);
    return row?.end ?? undefined;
  }

  read(id: number): Entry | undefined {
    const row = this.database
      .query<Row, [number]>("SELECT * FROM notifications WHERE id = ?")
      .get(id);
    return row ? toEntry(row) : undefined;
  }

  /** One entry as the browser gets it. */
  show(id: number): Notification | undefined {
    const entry = this.read(id);
    return entry && toNotification(entry);
  }

  openProblems(): Entry[] {
    return this.database
      .query<Row, []>(`SELECT * FROM notifications WHERE ${isOpenProblem}`)
      .all()
      .map(toEntry);
  }

  unread(): number {
    return this.database
      .query<{ count: number }, []>(
        "SELECT count(*) AS count FROM notifications WHERE read = 0 AND dismissed = 0",
      )
      .get()!.count;
  }

  page({
    source,
    unread = false,
    inbox = false,
    before,
  }: {
    source?: string;
    unread?: boolean;
    inbox?: boolean;
    before?: string;
  }): NotificationPage {
    const [at, id] = (before ?? "").split("-").map(Number);
    const rows = this.database
      .query<Row, Record<string, string | number | null>>(
        `SELECT * FROM notifications
        WHERE ($source IS NULL OR source = $source)
          AND ($unread = 0 OR (read = 0 AND dismissed = 0))
          AND ($inbox = 0 OR dismissed = 0)
          AND ($at IS NULL OR (at, id) < ($at, $id))
        ORDER BY at DESC, id DESC LIMIT $limit`,
      )
      .all({
        source: source ?? null,
        unread: Number(unread),
        inbox: Number(inbox),
        at: before ? (at ?? 0) : null,
        id: id ?? 0,
        limit: pageSize + 1,
      });
    const last = rows.length > pageSize ? rows[pageSize - 1] : undefined;
    return {
      notifications: rows
        .slice(0, pageSize)
        .map((row) => toNotification(toEntry(row))),
      next: last && `${last.at}-${last.id}`,
    };
  }

  private write(sql: string, ...values: (string | number | null)[]): void {
    if (this.database.query(sql).run(...values).changes > 0) this.changed();
  }

  private pushAndTell(id: number, push: Push): void {
    const entry = this.read(id);
    // One that is older than all others in a full inbox is already gone, so nothing has changed.
    if (!entry) return;
    if (push !== "none") this.listener.push(entry, push === "quiet");
    this.changed();
  }

  private changed(): void {
    this.revision += 1;
    this.listener.changed({ unread: this.unread(), revision: this.revision });
  }
}

function toEntry(row: Row): Entry {
  return {
    ...(JSON.parse(row.content) as Content),
    id: row.id,
    key: row.key,
    source: row.source,
    at: new Date(row.at).toISOString(),
    read: row.read === 1,
    dismissed: row.dismissed === 1,
    resolvedAt:
      row.resolved_at === null
        ? undefined
        : new Date(row.resolved_at).toISOString(),
  };
}

function toNotification(entry: Entry): Notification {
  const { key, endTitle, silent, isOngoing, isUntold, dismissed, ...rest } =
    entry;
  return rest;
}

const levels: Level[] = ["info", "warning", "critical"];

export function isWorse(level: Level, than: Level): boolean {
  return levels.indexOf(level) > levels.indexOf(than);
}
