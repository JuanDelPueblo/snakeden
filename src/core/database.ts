import { Database } from "bun:sqlite";
import { mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

/** Each entry runs once, in this order. Never change or remove one that has been released. */
const migrations = [
  `CREATE TABLE operations (
    id TEXT PRIMARY KEY,
    target_kind TEXT NOT NULL,
    target_id TEXT NOT NULL,
    status TEXT NOT NULL,
    operation TEXT NOT NULL
  ) STRICT;
  CREATE INDEX operations_by_target ON operations (target_id, id);`,

  // Times in the ntfy tables are seconds on ntfy's own clock. All others are milliseconds.
  `CREATE TABLE ntfy_topics (
    topic TEXT PRIMARY KEY,
    since INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE ntfy_messages (
    id TEXT PRIMARY KEY,
    topic TEXT NOT NULL,
    sequence TEXT NOT NULL,
    time INTEGER NOT NULL,
    expires INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX ntfy_messages_by_time ON ntfy_messages (time);
  CREATE INDEX ntfy_messages_by_sequence ON ntfy_messages (topic, sequence, time);

  CREATE TABLE notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key TEXT NOT NULL,
    source TEXT NOT NULL,
    at INTEGER NOT NULL,
    read INTEGER NOT NULL,
    resolved_at INTEGER,
    content TEXT NOT NULL
  ) STRICT;
  CREATE INDEX notifications_by_time ON notifications (at, id);
  CREATE INDEX notifications_by_key ON notifications (key, id);
  CREATE INDEX unread_notifications ON notifications (read) WHERE read = 0;
  CREATE TABLE muted_sources (id TEXT PRIMARY KEY) STRICT;
  CREATE TABLE push_devices (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    push INTEGER NOT NULL,
    subscription TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    problem TEXT
  ) STRICT;
  CREATE TABLE push_queue (
    device_id TEXT NOT NULL,
    key TEXT NOT NULL,
    notification_id INTEGER NOT NULL,
    quiet INTEGER NOT NULL,
    queued_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL,
    due_at INTEGER NOT NULL,
    PRIMARY KEY (device_id, key)
  ) STRICT;`,

  `CREATE TABLE accepted_updates (
    id TEXT PRIMARY KEY,
    -- Null while nobody knows whether GitHub has done it.
    merged_at INTEGER,
    content TEXT NOT NULL
  ) STRICT;`,
];

export function openDatabase(folder: string): Database {
  mkdirSync(folder, { recursive: true });
  const database = new Database(join(folder, "snakeden.sqlite"), {
    strict: true,
  });
  database.run("PRAGMA journal_mode = WAL");
  database.run("PRAGMA synchronous = NORMAL");
  migrate(database);
  return database;
}

export function migrate(database: Database): void {
  const { user_version: done } = database
    .query<{ user_version: number }, []>("PRAGMA user_version")
    .get()!;
  if (done > migrations.length) {
    throw new Error(
      "The database was written by a newer version of SnakeDen. Install that version again, or restore an older backup.",
    );
  }
  for (const [index, sql] of migrations.entries()) {
    if (index < done) continue;
    database.transaction(() => {
      database.run(sql);
      database.run(`PRAGMA user_version = ${index + 1}`);
    })();
  }
}

/** What to tell people about an error of the database that they can solve, if it is one. */
export function databaseProblem(error: unknown): string | undefined {
  return (error as { code?: unknown } | null)?.code === "SQLITE_FULL"
    ? "SnakeDen can't save anything, because its disk is full. Free up space on its machine."
    : undefined;
}

const day = 24 * 60 * 60 * 1000;

/**
 * Writes `backup/snakeden.sqlite` when the last one is older than a day. The live database is spread
 * over several files, so a copy of them taken while the den runs can be broken. This single file
 * never is, because it takes its final name only when it is complete.
 */
export function backUpDaily(database: Database, folder: string): void {
  const backup = join(folder, "backup", "snakeden.sqlite");
  const age =
    Date.now() -
    (statSync(backup, { throwIfNoEntry: false })?.mtimeMs ?? -Infinity);
  if (age < day) return;

  mkdirSync(join(folder, "backup"), { recursive: true });
  const unfinished = `${backup}.unfinished`;
  rmSync(unfinished, { force: true });
  database.query("VACUUM INTO ?").run(unfinished);
  renameSync(unfinished, backup);
}
