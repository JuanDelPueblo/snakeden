import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backUpDaily, openDatabase } from "./database.ts";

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
  backUpDaily(database, folder);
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
