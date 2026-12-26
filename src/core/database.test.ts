import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import fs, {
  mkdtempSync,
  readdirSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backUpDaily, openDatabase } from "./database.ts";

test("an existing inbox keeps its entries when the dismissal column is added", () => {
  // Schema 10 is the last version without a separate dismissal flag.
  const folder = mkdtempSync(join(tmpdir(), "snakeden-"));
  const old = new Database(join(folder, "snakeden.sqlite"), { strict: true });
  old.run(`CREATE TABLE notifications (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key TEXT NOT NULL,
    source TEXT NOT NULL,
    at INTEGER NOT NULL,
    read INTEGER NOT NULL,
    resolved_at INTEGER,
    content TEXT NOT NULL
  ) STRICT`);
  old
    .query(
      `INSERT INTO notifications (key, source, at, read, resolved_at, content)
    VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run("alert:pool", "alerts", 1000, 1, null, '{"title":"A pool needs you"}');
  old.run("PRAGMA user_version = 10");
  old.close();

  const migrated = openDatabase(folder);
  expect(
    migrated.query<{ user_version: number }, []>("PRAGMA user_version").get()!
      .user_version,
  ).toBeGreaterThan(10);
  expect(
    migrated
      .query(
        "SELECT id, key, source, at, read, resolved_at, dismissed, content FROM notifications",
      )
      .all(),
  ).toEqual([
    {
      id: 1,
      key: "alert:pool",
      source: "alerts",
      at: 1000,
      read: 1,
      resolved_at: null,
      dismissed: 0,
      content: '{"title":"A pool needs you"}',
    },
  ]);
  migrated.close();
  const before = new Database(
    join(folder, "backup", "snakeden-before-update.sqlite"),
    { readonly: true },
  );
  expect(before.query("PRAGMA user_version").get()).toEqual({
    user_version: 10,
  });
  expect(before.query("SELECT key, read FROM notifications").get()).toEqual({
    key: "alert:pool",
    read: 1,
  });
  before.close();
  rmSync(folder, { recursive: true });
});

test("the backup is one complete file, replaced after a day", () => {
  const folder = mkdtempSync(join(tmpdir(), "snakeden-"));
  const backup = join(folder, "backup", "snakeden.sqlite");
  const countIn = (path: string) => {
    using copy = new Database(path, { readonly: true });
    return copy.query("SELECT count(*) AS n FROM operations").get();
  };
  const database = openDatabase(folder);
  const add = (id: string) =>
    database
      .query("INSERT INTO operations VALUES (?, 'app', 'a', 'failed', '{}')")
      .run(id);

  add("1");
  backUpDaily(database, folder);
  expect(countIn(backup)).toEqual({ n: 1 });

  add("2");
  // A filesystem can record a fraction of a millisecond that Date.now() drops.
  const now = Date.now();
  const justWritten = (now + 0.5) / 1000;
  utimesSync(backup, justWritten, justWritten);
  const clock = spyOn(Date, "now").mockReturnValue(now);
  try {
    backUpDaily(database, folder);
  } finally {
    clock.mockRestore();
  }
  expect(countIn(backup)).toEqual({ n: 1 });

  const yesterday = Date.now() / 1000 - 25 * 60 * 60;
  utimesSync(backup, yesterday, yesterday);
  backUpDaily(database, folder);
  expect(countIn(backup)).toEqual({ n: 2 });

  // The clock was a year ahead when this one was written.
  add("3");
  const nextYear = Date.now() / 1000 + 365 * 24 * 60 * 60;
  utimesSync(backup, nextYear, nextYear);
  backUpDaily(database, folder);
  expect(countIn(backup)).toEqual({ n: 3 });
  expect(readdirSync(join(folder, "backup"))).toEqual(["snakeden.sqlite"]);

  database.close();
  rmSync(folder, { recursive: true });
});

test("the database from before an update stays until the next update", () => {
  const folder = mkdtempSync(join(tmpdir(), "snakeden-"));
  const kept = join(folder, "backup", "snakeden-before-update.sqlite");
  const versionOf = (path: string) => {
    using copy = new Database(path, { readonly: true });
    return copy.query("PRAGMA user_version").get();
  };
  openDatabase(folder).close();
  // There is nothing to go back to from the first version.
  expect(readdirSync(folder)).not.toContain("backup");

  // This is what the first version wrote.
  rmSync(join(folder, "snakeden.sqlite"));
  const old = new Database(join(folder, "snakeden.sqlite"));
  old.run(`CREATE TABLE operations (
    id TEXT PRIMARY KEY,
    target_kind TEXT NOT NULL,
    target_id TEXT NOT NULL,
    status TEXT NOT NULL,
    operation TEXT NOT NULL
  ) STRICT`);
  old.run("PRAGMA user_version = 1");
  old.close();

  const database = openDatabase(folder);
  backUpDaily(database, folder);
  database.close();
  expect(versionOf(join(folder, "snakeden.sqlite"))).not.toEqual({
    user_version: 1,
  });
  expect(versionOf(kept)).toEqual({ user_version: 1 });
  openDatabase(folder).close();
  expect(versionOf(kept)).toEqual({ user_version: 1 });
  rmSync(folder, { recursive: true });
});

test("a backup is on the disk before it replaces the last one", () => {
  const folder = mkdtempSync(join(tmpdir(), "snakeden-"));
  const database = openDatabase(folder);
  const events: string[] = [];
  const { fsyncSync, renameSync } = fs;
  const flush = spyOn(fs, "fsyncSync").mockImplementation((file) => {
    events.push(`flush ${readlinkSync(`/proc/self/fd/${file}`)}`);
    fsyncSync(file);
  });
  const rename = spyOn(fs, "renameSync").mockImplementation((from, to) => {
    events.push("replace");
    renameSync(from, to);
  });
  backUpDaily(database, folder);
  flush.mockRestore();
  rename.mockRestore();
  const backup = join(folder, "backup");
  expect(events).toEqual([
    `flush ${backup}/snakeden.sqlite.unfinished`,
    "replace",
    `flush ${backup}`,
  ]);
  database.close();
  rmSync(folder, { recursive: true });
});

test("a damaged database names the backup to restore", () => {
  const folder = mkdtempSync(join(tmpdir(), "snakeden-"));
  writeFileSync(join(folder, "snakeden.sqlite"), "not a database".repeat(100));
  expect(() => openDatabase(folder)).toThrow(
    "is damaged. Restore backup/snakeden.sqlite",
  );
  rmSync(folder, { recursive: true });
});

test("a database that was lost comes back from its backup", () => {
  const folder = mkdtempSync(join(tmpdir(), "snakeden-"));
  const path = join(folder, "snakeden.sqlite");
  const log = spyOn(console, "error").mockImplementation(() => {});
  const first = openDatabase(folder);
  first.run("INSERT INTO preferences VALUES ('name', 'Alex')");
  backUpDaily(first, folder);
  first.close();

  const lose = [
    () => rmSync(path),
    // This is what a damaged file system can leave.
    () => writeFileSync(path, ""),
  ];
  for (const one of lose) {
    one();
    writeFileSync(`${path}-wal`, "of the lost database");
    const database = openDatabase(folder);
    expect(database.query("SELECT * FROM preferences").all()).toEqual([
      { key: "name", value: "Alex" },
    ]);
    database.close();
  }
  expect(log).toHaveBeenCalledTimes(2);
  log.mockRestore();
  rmSync(folder, { recursive: true });
});

test("a disk without space for SQLite's own files doesn't stop the den", () => {
  const folder = mkdtempSync(join(tmpdir(), "snakeden-"));
  openDatabase(folder).close();
  // SQLite can't create the file behind this link.
  symlinkSync(
    join(folder, "missing", "file"),
    join(folder, "snakeden.sqlite-shm"),
  );
  const database = openDatabase(folder);
  database.run("INSERT INTO preferences VALUES ('name', 'Alex')");
  expect(database.query("SELECT * FROM preferences").all()).toHaveLength(1);
  database.close();
  rmSync(folder, { recursive: true });
});
