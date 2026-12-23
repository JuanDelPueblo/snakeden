// Stands in for a real app of notes: SQLite in /data, a secret as a file, two ports, and a database that
// only newer versions can read. A broken version changes the database and then doesn't work.
import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync } from "node:fs";

const { version, broken } = JSON.parse(
  readFileSync(`${import.meta.dir}/release.json`, "utf8"),
) as { version: number; broken: boolean };
const { SERVER_SECRET, SECRET_FILE, PUBLIC_ORIGIN } = process.env;
if (!SERVER_SECRET) throw new Error("SERVER_SECRET is missing");
const { project } = SECRET_FILE
  ? JSON.parse(readFileSync(SECRET_FILE, "utf8"))
  : {};

const database = new Database("/data/notes.sqlite", { create: true });
database.run("PRAGMA journal_mode = WAL");
database.run("CREATE TABLE IF NOT EXISTS about (version INTEGER)");
const { version: written = version } = (database
  .query("SELECT max(version) AS version FROM about")
  .get() ?? {}) as { version?: number };
if ((written ?? 0) > version) {
  throw new Error(
    `The database is of version ${written}, and this is ${version}`,
  );
}
database.run(
  "CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, text TEXT NOT NULL)",
);
database.run("INSERT INTO about VALUES (?)", [version]);
mkdirSync("/data/uploads", { recursive: true });
if (broken) {
  database.run("ALTER TABLE notes RENAME COLUMN text TO body");
  throw new Error("This version is broken");
}

Bun.serve({
  port: 8080,
  async fetch(request) {
    const { pathname } = new URL(request.url);
    if (pathname === "/api/health") return Response.json({ ok: true });
    if (pathname === "/api/about") {
      // Each start adds one. A version that was taken back has left none.
      const starts = database.query("SELECT version FROM about").values();
      return Response.json({
        starts: starts.flat(),
        ...{ version, project, origin: PUBLIC_ORIGIN, user: process.getuid!() },
        client: request.headers.get("x-forwarded-for"),
      });
    }
    // The tests only use this from where the owner sits.
    if (request.headers.get("authorization") !== `Bearer ${SERVER_SECRET}`) {
      return new Response("Sign in first\n", { status: 401 });
    }
    if (request.method === "POST") {
      const text = await request.text();
      database.run("INSERT INTO notes (text) VALUES (?)", [text]);
      await Bun.write(`/data/uploads/${Bun.hash(text)}`, text);
      return new Response("Saved\n");
    }
    const notes = database.query("SELECT text FROM notes ORDER BY id").all();
    return Response.json(notes.map((one) => (one as { text: string }).text));
  },
});
Bun.serve({ port: 8765, fetch: () => new Response("The bridge\n") });
console.log(`Notes ${version} is ready`);
