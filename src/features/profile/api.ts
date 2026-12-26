import type { Database } from "bun:sqlite";
import type { Den } from "../../core/den.ts";
import { Problem } from "../../core/drivers.ts";
import { type Api, readBody } from "../../core/http.ts";
import type { HomeLayout, HomeSection } from "../../core/types.ts";

const nameKey = "name";
const homeKey = "home";
const longestName = 40;
// Accept the group names already allowed in an app link from the machine.
const longestSectionName = 300;
const mostSections = 100;
const mostTiles = 1000;
const tileId = /^[0-9a-f]{32}$/;

const invalidRequest = () =>
  new Problem("The request isn't valid. Reload the page.", 400);

function cleanSections(value: unknown): HomeSection[] | null {
  if (value === null) return null;
  if (!Array.isArray(value)) throw invalidRequest();
  if (value.length > mostSections) {
    throw new Problem(`Home can have ${mostSections} sections at most.`, 400);
  }
  const names = new Set<string>();
  const tiles = new Set<string>();
  let count = 0;
  return value.map((section): HomeSection => {
    if (
      typeof section !== "object" ||
      section === null ||
      Array.isArray(section)
    ) {
      throw invalidRequest();
    }
    const fields = section as Record<string, unknown>;
    if (Object.keys(fields).some((key) => key !== "name" && key !== "tiles")) {
      throw invalidRequest();
    }
    const { name, tiles: list } = fields;
    if (typeof name !== "string") throw invalidRequest();
    const clean = name.trim();
    if (clean === "") {
      throw new Problem("A section name can't be empty.", 400);
    }
    if (clean.length > longestSectionName) {
      throw new Problem(
        `A section name can have ${longestSectionName} characters at most.`,
        400,
      );
    }
    const folded = clean.toLowerCase();
    if (names.has(folded)) {
      throw new Problem("Two sections have the same name.", 400);
    }
    names.add(folded);
    if (!Array.isArray(list)) throw invalidRequest();
    count += list.length;
    if (count > mostTiles) {
      throw new Problem(`Home can have ${mostTiles} tiles at most.`, 400);
    }
    return {
      name: clean,
      tiles: list.map((id): string => {
        if (typeof id !== "string" || !tileId.test(id)) {
          throw new Problem("A tile ID isn't valid. Reload the page.", 400);
        }
        if (tiles.has(id)) {
          throw new Problem("A tile can only be in one place at a time.", 400);
        }
        tiles.add(id);
        return id;
      }),
    };
  });
}

function readHomeLayout(value: unknown): HomeLayout {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw invalidRequest();
  }
  const fields = value as Record<string, unknown>;
  if (
    Object.keys(fields).some((key) => key !== "revision" && key !== "sections")
  ) {
    throw invalidRequest();
  }
  const { revision, sections } = fields;
  if (
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    revision < 0
  ) {
    throw invalidRequest();
  }
  return { revision, sections: cleanSections(sections) };
}

/** Everybody logs in with the same password, so there is one name and one shared Home layout. */
export function profileApi(database: Database): (den: Den) => Api {
  const save = database.query(
    "INSERT INTO preferences VALUES (?, ?) ON CONFLICT DO UPDATE SET value = excluded.value",
  );
  const remove = database.query("DELETE FROM preferences WHERE key = ?");
  const read = (key: string) =>
    database
      .query<{ value: string }, [string]>(
        "SELECT value FROM preferences WHERE key = ?",
      )
      .get(key)?.value;

  const storedHome = (): HomeLayout | undefined => {
    const value = read(homeKey);
    if (value === undefined) return undefined;
    try {
      return readHomeLayout(JSON.parse(value) as unknown);
    } catch {
      // A damaged preference falls back to the initial layout.
      return undefined;
    }
  };

  const commit = database.transaction(
    (revision: number, sections: HomeSection[] | null): HomeLayout => {
      const current = storedHome()?.revision ?? 0;
      if (revision !== current) {
        throw new Problem(
          "Home changed on another device. Reload the layout and try again.",
          409,
        );
      }
      if (current >= Number.MAX_SAFE_INTEGER) {
        throw new Problem("Home has too many saved revisions.", 409);
      }
      const next = { revision: current + 1, sections };
      save.run(homeKey, JSON.stringify(next));
      return next;
    },
  );

  return ({ state }) => {
    const publish = () => {
      const name = read(nameKey);
      const home = storedHome();
      state.setProfile({
        name,
        ...(home !== undefined && { home }),
      });
    };
    publish();

    return {
      "/api/profile": {
        async POST(request) {
          const { name } = await readBody(request);
          if (typeof name !== "string") {
            throw invalidRequest();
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
          publish();
          return Response.json({ name: clean });
        },
      },
      "/api/profile/home": {
        async POST(request) {
          const body = await readBody(request);
          const { revision, sections } = readHomeLayout(body);
          const next = commit(revision, sections);
          publish();
          return Response.json(next);
        },
      },
    };
  };
}
