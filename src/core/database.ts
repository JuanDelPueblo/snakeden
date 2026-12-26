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

  `CREATE TABLE machines (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    agent_key TEXT NOT NULL UNIQUE,
    joined_at INTEGER NOT NULL,
    -- What runs again after a restart that has begun, as JSON.
    restarting TEXT
  ) STRICT;
  CREATE TABLE invitations (
    key_hash TEXT PRIMARY KEY,
    machine_id TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    -- The public key that used it.
    used_by TEXT
  ) STRICT;`,

  `CREATE TABLE failed_updates (
    -- The files and the images of the version.
    version TEXT PRIMARY KEY,
    failed_at INTEGER NOT NULL
  ) STRICT;`,

  `CREATE TABLE command_keys (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    rights TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    -- Stands for the password of the den at that time.
    login TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    used_at INTEGER
  ) STRICT;`,

  `CREATE TABLE passkeys (
    -- As the device has named it.
    id TEXT PRIMARY KEY,
    -- The host that it belongs to. It's worth nothing at any other.
    host TEXT NOT NULL,
    name TEXT NOT NULL,
    -- As JSON. Nobody can log in with it.
    public_key TEXT NOT NULL,
    counter INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    used_at INTEGER
  ) STRICT;`,

  // Where to continue a topic that isn't up to date: the id of a message, or "all".
  `ALTER TABLE ntfy_topics ADD COLUMN behind TEXT;
  CREATE TABLE followed_topics (
    topic TEXT PRIMARY KEY,
    added_at INTEGER NOT NULL
  ) STRICT;`,

  `CREATE TABLE connection_states (
    -- As in ListedConnection.
    connection TEXT NOT NULL,
    at INTEGER NOT NULL,
    works INTEGER NOT NULL,
    problem TEXT,
    -- When this state began, also under a den before this one.
    since INTEGER NOT NULL,
    PRIMARY KEY (connection, at)
  ) STRICT;
  CREATE TABLE connection_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    connection TEXT NOT NULL,
    at INTEGER NOT NULL,
    text TEXT NOT NULL,
    kind TEXT
  ) STRICT;
  CREATE INDEX connection_events_by_connection ON connection_events (connection, id);
  -- When a den ran, because it knows nothing about the time between.
  CREATE TABLE den_runs (
    started_at INTEGER PRIMARY KEY,
    seen_at INTEGER NOT NULL
  ) STRICT;`,

  `ALTER TABLE notifications ADD COLUMN dismissed INTEGER NOT NULL DEFAULT 0;`,
];

/** An older version of the den can start from this one. The next change of the tables replaces it. */
const beforeUpdate = "snakeden-before-update.sqlite";

export function openDatabase(folder: string): Database {
  fs.mkdirSync(folder, { recursive: true });
  const path = join(folder, "snakeden.sqlite");
  const size = fs.statSync(path, { throwIfNoEntry: false })?.size ?? 0;
  if (size === 0) restore(folder, path);
  let database: Database;
  try {
    database = connect(path, "NORMAL");
  } catch (error) {
    const { code = "" } = error as { code?: string };
    if (/^SQLITE_(NOTADB|CORRUPT)/.test(code)) {
      throw new Error(
        `${path} is damaged. Restore backup/snakeden.sqlite as docs/architecture.md describes under "The database".`,
        { cause: error },
      );
    }
    // On a full disk, SQLite can't create the file through which programs share a database. It does
    // without that file when it keeps the others out.
    database = connect(path, "EXCLUSIVE");
  }
  const version = versionOf(database);
  if (version > 0 && version < migrations.length) {
    backUp(database, folder, beforeUpdate);
  }
  migrate(database);
  return database;
}

function connect(path: string, lockingMode: "NORMAL" | "EXCLUSIVE"): Database {
  const database = new Database(path, { strict: true });
  try {
    database.run(`PRAGMA locking_mode = ${lockingMode}`);
    database.run("PRAGMA journal_mode = WAL");
    database.run("PRAGMA synchronous = NORMAL");
    // Only now does SQLite open all of its files.
    versionOf(database);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

/**
 * Goes on from the daily backup when the database is lost. A new database would replace that backup
 * within a day, and then nothing would be left.
 */
function restore(folder: string, path: string): void {
  const backup = join(folder, "backup", "snakeden.sqlite");
  if (!fs.existsSync(backup)) return;
  // It belongs to the database that is gone, and would damage this one.
  fs.rmSync(`${path}-wal`, { force: true });
  const unfinished = `${path}.unfinished`;
  fs.copyFileSync(backup, unfinished);
  flush(unfinished);
  fs.renameSync(unfinished, path);
  flush(folder);
  console.error(`${path} was missing or empty. SnakeDen restored its backup.`);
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
  const { code } = (error ?? {}) as { code?: unknown };
  return code === "SQLITE_FULL" || code === "ENOSPC"
    ? "SnakeDen can't save anything, because its disk is full. Free up space on its machine."
    : undefined;
}

const day = 24 * 60 * 60 * 1000;

/** Writes `backup/snakeden.sqlite` when the last one is older than a day. */
export function backUpDaily(database: Database, folder: string): void {
  const backup = join(folder, "backup", "snakeden.sqlite");
  const written = fs.statSync(backup, { throwIfNoEntry: false })?.mtimeMs;
  // Compare whole milliseconds so a new file doesn't look like a clock error.
  const age = Date.now() - Math.floor(written ?? -Infinity);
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
