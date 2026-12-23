import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { createHash, createHmac } from "node:crypto";
import { parseCron } from "./platform/cron.ts";
import * as ownCrypto from "./platform/crypto.ts";
import { Database as OwnDatabase, loadSqlite } from "./platform/sqlite.ts";

test("nothing else imports the demo, so no other build has it", async () => {
  const importers: string[] = [];
  for await (const file of new Bun.Glob("{src,scripts}/**/*.{ts,tsx}").scan()) {
    if (file.startsWith("src/demo/")) continue;
    const text = await Bun.file(file).text();
    if (/(from|import)\s*\(?"[^"]*\/demo\//.test(text)) importers.push(file);
  }
  expect(importers).toEqual([]);
});

test("the database of the demo answers like the real one", async () => {
  await loadSqlite();
  const real = new Database(":memory:", { strict: true });
  const own = new OwnDatabase() as unknown as Database;
  const [expected, found] = [real, own].map((database) => {
    database.run(
      "CREATE TABLE notes (id INTEGER PRIMARY KEY, text TEXT) STRICT",
    );
    const add = database.query("INSERT INTO notes (text) VALUES ($text)");
    const results: unknown[] = [
      add.run({ text: "one" }),
      add.run({ text: null }),
    ];
    const fail = database.transaction(() => {
      add.run({ text: "gone" });
      throw new Error("No");
    });
    const outer = database.transaction(() => {
      add.run({ text: "kept" });
      expect(fail).toThrow("No");
    });
    outer();
    results.push(
      database.query("SELECT * FROM notes ORDER BY id").all(),
      database.query("SELECT text FROM notes WHERE id = ?").get(1),
      database.query("SELECT text FROM notes WHERE id = ?").get(9),
      database.run("DELETE FROM notes WHERE id > ?", [1]).changes,
    );
    return results;
  });
  expect(found).toEqual(expected!);
});

test("the hashes of the demo are the real ones", () => {
  for (const text of ["", "a", "ä".repeat(200)]) {
    expect(ownCrypto.createHash("sha256").update(text).digest("base64url")) //
      .toBe(createHash("sha256").update(text).digest("base64url"));
    expect(
      ownCrypto.createHmac("sha256", "key").update(text).digest("hex"),
    ).toBe(createHmac("sha256", "key").update(text).digest("hex"));
  }
});

test("a schedule of the demo comes at the same time as the real one", () => {
  // The clocks change in between.
  const moments = ["2026-03-28T23:30:10Z", "2026-07-31T12:00:00Z"];
  const wrong = [
    "* * * *",
    "60 * * * *",
    "0 0 0 * *",
    "0 0 * * x",
    "*/0 * * * *",
  ];
  const right = [
    ...["* * * * *", "0 2 * * *", "30 2 * * 1-5", "*/20 1-3 * * SUN"],
    ...["0 0 13 * 5", "0 0 31 2 *", "0 0 29 2 *", "0 0 * jan mon-fri"],
    ...["5/15 * * * *", "0 0 */2 * 1", "0 0 * * 7", "15,45 23 1,15 */3 *"],
  ];
  const outcomeOf = (parse: () => Date | null) => {
    try {
      return parse()?.toISOString();
    } catch {
      return "wrong";
    }
  };
  for (const schedule of [...right, ...wrong]) {
    for (const at of moments.map((text) => new Date(text))) {
      for (const tz of [undefined, "UTC", "Europe/Berlin", "Asia/Kolkata"]) {
        const real = outcomeOf(() => Bun.cron.parse(schedule, at, { tz }));
        const own = outcomeOf(() => parseCron(schedule, at, { tz }));
        expect(`${schedule} ${tz} ${own}`).toBe(`${schedule} ${tz} ${real}`);
      }
    }
  }
});
