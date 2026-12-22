import type { Database } from "bun:sqlite";
import { logError } from "../../core/log.ts";

/** Keeps something that TrueNAS doesn't tell, so that a restart of the den doesn't lose it. */
export function createMemory<T>(
  database: Database,
  key: string,
  /** What it holds, for the log. */
  what: string,
) {
  let saved = database
    .query<{ value: string }, [string]>(
      "SELECT value FROM preferences WHERE key = ?",
    )
    .get(key)?.value;
  return {
    /** What it held when the den started. */
    entries: (saved ? JSON.parse(saved) : []) as [string, T][],
    save(entries: Map<string, T>) {
      const value = JSON.stringify([...entries]);
      if (value === (saved ?? "[]")) return;
      try {
        database
          .query(
            "INSERT INTO preferences VALUES (?, ?) ON CONFLICT DO UPDATE SET value = excluded.value",
          )
          .run(key, value);
        saved = value;
      } catch (error) {
        logError(`Couldn't save ${what}`, error);
      }
    },
  };
}
