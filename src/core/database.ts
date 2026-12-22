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
