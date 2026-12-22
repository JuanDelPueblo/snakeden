import { Database } from "bun:sqlite";
import fs from "node:fs";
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

  `CREATE TABLE preferences (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  ) STRICT;`,

  `-- What the den made for an app. It outlives the app while something of it is left.
  CREATE TABLE app_records (
    app_id TEXT PRIMARY KEY,
    content TEXT NOT NULL
  ) STRICT;
  CREATE TABLE app_undo (
    id TEXT PRIMARY KEY,
    app_id TEXT NOT NULL,
    content TEXT NOT NULL
  ) STRICT;
  CREATE INDEX app_undo_by_app ON app_undo (app_id, id);
  CREATE TABLE blocked_versions (
    app_id TEXT NOT NULL,
    service TEXT NOT NULL,
    image TEXT NOT NULL,
    PRIMARY KEY (app_id, service, image)
  ) STRICT;`,
];

/** An older version of the den can start from this one. The next change of the tables replaces it. */
const beforeUpdate = "snakeden-before-update.sqlite";

export function openDatabase(folder: string): Database {
  fs.mkdirSync(folder, { recursive: true });
  const database = new Database(join(folder, "snakeden.sqlite"), {
    strict: true,
  });
  database.run("PRAGMA journal_mode = WAL");
  // With NORMAL, a power cut can take the last entries, and one of them may say what was just made.
  database.run("PRAGMA synchronous = FULL");
  const version = versionOf(database);
  if (version > 0 && version < migrations.length) {
    backUp(database, folder, beforeUpdate);
  }
  migrate(database);
  return database;
}

export function migrate(database: Database): void {
  const done = versionOf(database);
  if (done > migrations.length) {
    throw new Error(
      "The database was written by a newer version of SnakeDen. Install that version again, or go back to backup/snakeden-before-update.sqlite.",
    );
  }
  if (done === migrations.length) return;
  // All or none, or the backup of a second try would already have some of them.
  database.transaction(() => {
    for (const sql of migrations.slice(done)) database.run(sql);
    database.run(`PRAGMA user_version = ${migrations.length}`);
  })();
}

/** How many migrations the database has. */
function versionOf(database: Database): number {
  return database
    .query<{ user_version: number }, []>("PRAGMA user_version")
    .get()!.user_version;
}

/** What to tell people about an error of the database that they can solve, if it is one. */
export function databaseProblem(error: unknown): string | undefined {
  return (error as { code?: unknown } | null)?.code === "SQLITE_FULL"
    ? "SnakeDen can't save anything, because its disk is full. Free up space on its machine."
    : undefined;
}

const day = 24 * 60 * 60 * 1000;

/** Writes `backup/snakeden.sqlite` when the last one is older than a day. */
export function backUpDaily(database: Database, folder: string): void {
  const backup = join(folder, "backup", "snakeden.sqlite");
  const age =
    Date.now() -
    (fs.statSync(backup, { throwIfNoEntry: false })?.mtimeMs ?? -Infinity);
  // One from the future was written by a clock that was wrong.
  if (age >= 0 && age < day) return;
  backUp(database, folder, "snakeden.sqlite");
}

/**
 * The live database is spread over several files, so a copy of them taken while the den runs can be
 * broken. This single file never is, because it takes its final name only when it is complete and on
 * the disk. SQLite doesn't wait for that by itself.
 */
function backUp(database: Database, folder: string, name: string): void {
  const backups = join(folder, "backup");
  const backup = join(backups, name);
  fs.mkdirSync(backups, { recursive: true });
  const unfinished = `${backup}.unfinished`;
  fs.rmSync(unfinished, { force: true });
  database.query("VACUUM INTO ?").run(unfinished);
  flush(unfinished);
  fs.renameSync(unfinished, backup);
  // Makes the new name last too.
  flush(backups);
}

/** Waits until a file or the names in a folder are on the disk, where a power cut can't undo them. */
function flush(path: string): void {
  const file = fs.openSync(path, "r");
  try {
    fs.fsyncSync(file);
  } finally {
    fs.closeSync(file);
  }
}
