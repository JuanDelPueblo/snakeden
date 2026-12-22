import { Database } from "bun:sqlite";
import { migrate } from "./database.ts";

/** A new database in memory, with all tables. */
export function openTestDatabase(): Database {
  const database = new Database(":memory:", { strict: true });
  migrate(database);
  return database;
}
