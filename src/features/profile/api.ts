import type { Database } from "bun:sqlite";
import type { Den } from "../../core/den.ts";
import { Problem } from "../../core/drivers.ts";
import { type Api, readBody } from "../../core/http.ts";

const nameKey = "name";
const longestName = 40;

/** Everybody logs in with the same password, so there is one name, and every device shows it. */
export function profileApi(database: Database): (den: Den) => Api {
  const save = database.query(
    "INSERT INTO preferences VALUES (?, ?) ON CONFLICT DO UPDATE SET value = excluded.value",
  );
  const remove = database.query("DELETE FROM preferences WHERE key = ?");
  const read = () =>
    database
      .query<{ value: string }, [string]>(
        "SELECT value FROM preferences WHERE key = ?",
      )
      .get(nameKey)?.value;

  return ({ state }) => {
    state.setProfile({ name: read() });
    return {
      "/api/profile": {
        async POST(request) {
          const { name } = await readBody(request);
          if (typeof name !== "string") {
            throw new Problem("The request isn't valid. Reload the page.", 400);
          }
          const clean = name.replace(/\s+/g, " ").trim();
          if (clean.length > longestName) {
            throw new Problem(
              `That name is too long. Use ${longestName} characters or fewer.`,
              400,
            );
          }
          if (clean === "") remove.run(nameKey);
          else save.run(nameKey, clean);
          state.setProfile({ name: clean || undefined });
          return Response.json({ name: clean });
        },
      },
    };
  };
}
