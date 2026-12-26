import type { App, Bookmark, RunState } from "@/core/types.ts";

/** One thing that a person opens: an app, a part of an app with its own name, or a bookmark. */
export type Tile = {
  key: string;
  name: string;
  /** What the tile opens. */
  url: string;
  description?: string;
  icon?: string;
  group?: string;
  linkId?: string;
  /** Bookmarks have neither a state nor an app. */
  state?: RunState;
  app?: App;
};

/** Whether nothing answers at the address of an app or a part, so that its page here helps more. */
export const isOff = (state: RunState | undefined, isOffline: boolean) =>
  isOffline || state === "stopped";

/** The tiles of an app. An app without a link has none. */
export function tilesOf(app: App): Tile[] {
  const parts = app.links.flatMap(({ label, url, tile }): Tile[] => {
    if (!tile) return [];
    const { service, ...look } = tile;
    const state = app.services.find(({ name }) => name === service)?.state;
    return [
      {
        key: `${app.id} ${url}`,
        name: label,
        url,
        ...look,
        state: state ?? app.state,
        app,
      },
    ];
  });
  const [link] = app.links;
  if (parts.length > 0 || !link) return parts;
  const { id, name, description, icon, group, state } = app;
  const { url } = link;
  return [{ key: id, name, url, description, icon, group, state, app }];
}

const { compare } = new Intl.Collator("en", { numeric: true });

/**
 * Tiles in groups, both by name. The order of the systems below can change at any time, and a person
 * finds a tile by its place.
 */
export function groupTiles(
  apps: App[],
  bookmarks: Bookmark[],
): { name: string | undefined; tiles: Tile[] }[] {
  const tiles = [
    ...apps.flatMap(tilesOf),
    ...bookmarks.map((one): Tile => ({
      key: one.linkId ? `link:${one.linkId}` : `${one.name} ${one.url}`,
      ...one,
    })),
  ].sort((a, b) => compare(a.name, b.name) || compare(a.key, b.key));
  // The editor treats names case-insensitively. Use one "Other" section
  // when a configured group and the fallback have the same name.
  const groups = Map.groupBy(
    tiles,
    ({ group }) => group?.trim().toLowerCase() || "other",
  );
  return [...groups.values()]
    .map((members) => ({
      name: members.find(({ group }) => group?.trim())?.group?.trim(),
      tiles: members,
    }))
    .sort((a, b) =>
      a.name && b.name
        ? compare(a.name, b.name)
        : Number(!a.name) - Number(!b.name),
    );
}
