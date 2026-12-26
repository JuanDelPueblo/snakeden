import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { bookmarkOf, linkGroup } from "@/core/home-links.ts";
import type { HomeLink, HomeSection } from "@/core/types.ts";
import type { Tile } from "@/web/tiles.ts";

type Group = { name?: string; tiles: Tile[] };
export type PlacedTile = Tile & { id: string };
export type Section = {
  name: string;
  /** A missing link keeps its ID in sequence until the machine reports it again. */
  slots: (PlacedTile | string)[];
};

export function visible({ slots }: Section): PlacedTile[] {
  return slots.filter((slot) => typeof slot !== "string");
}

const encoder = new TextEncoder();
// Position data uses stable IDs even when a link's address changes.
function idOf(tile: Tile): string {
  if (tile.linkId) return tile.linkId;
  const key = (tile.app ? "app:" : "bookmark:") + tile.key;
  return bytesToHex(sha256(encoder.encode(key)).subarray(0, 16));
}

/** Resolve saved positions against today's links. New tiles follow the saved ones in their default section. */
export function arrange(
  groups: Group[],
  saved?: HomeSection[] | null,
): Section[] {
  const tiles = new Map<string, PlacedTile>();
  const defaults = groups.map(({ name, tiles: links }) => ({
    name: name ?? (groups.length === 1 ? "Apps" : "Other"),
    ids: links.map((tile) => {
      const id = idOf(tile);
      tiles.set(id, { ...tile, id });
      return id;
    }),
  }));
  const sections = (saved ?? []).map(({ name, tiles: ids }): Section => {
    const slots = ids.map((id) => {
      const tile = tiles.get(id);
      tiles.delete(id);
      return tile ?? id;
    });
    return { name, slots };
  });
  for (const { name, ids } of defaults) {
    const added = ids.flatMap((id) => {
      const found = tiles.get(id);
      if (!found) return [];
      tiles.delete(id);
      return [found];
    });
    if (!added.length) continue;
    const match = sections.find(
      (one) => one.name.toLowerCase() === name.toLowerCase(),
    );
    if (match) match.slots.push(...added);
    else sections.push({ name, slots: added });
  }
  return sections;
}

export function toLayout(sections: Section[]): HomeSection[] {
  return sections.map(({ name, slots }) => ({
    name,
    tiles: slots.map((slot) => (typeof slot === "string" ? slot : slot.id)),
  }));
}

/** A link edit can change its address without changing any of the positions. */
export function linksOf(sections: Section[]): HomeLink[] {
  return sections.flatMap((section) =>
    visible(section).flatMap(({ linkId, name, url }) =>
      linkId ? [{ id: linkId, name, url }] : [],
    ),
  );
}

export function removeLink(sections: Section[], id: string): Section[] {
  return sections.map(({ name, slots }) => ({
    name,
    slots: slots.filter(
      (slot) => typeof slot === "string" || slot.linkId !== id,
    ),
  }));
}

/** Offer Links even on a new den. Only create that section if it gets a link. */
export function placeLink(
  sections: Section[],
  link: HomeLink,
  to: Place,
): Section[] {
  const next = removeLink(sections, link.id);
  if (to.section === next.length) next.push({ name: linkGroup, slots: [] });
  const tile = { ...bookmarkOf(link), id: link.id, key: `link:${link.id}` };
  const group = next[to.section]!;
  const from = { section: to.section, tile: visible(group).length };
  group.slots.push(tile);
  return move(next, from, to);
}

/** Both dragging and the position dialog name the final position, after removing the item. */
export type Place = { section: number; tile?: number };

export function move(sections: Section[], from: Place, to: Place): Section[] {
  if (from.section === to.section && from.tile === to.tile) return sections;
  const next = sections.slice();
  if (from.tile === undefined) {
    const [section] = next.splice(from.section, 1);
    next.splice(to.section, 0, section!);
  } else {
    const before = next[from.section]!;
    const tile = visible(before)[from.tile]!;
    next[from.section] = {
      ...before,
      slots: before.slots.filter((slot) => slot !== tile),
    };
    const after = next[to.section]!;
    // The user chooses "First" or "After X". Leave unrelated and unavailable links in order.
    const shown = visible(after);
    const at = to.tile ?? shown.length;
    const anchor = at > 0 ? shown[at - 1] : undefined;
    const index = anchor ? after.slots.indexOf(anchor) + 1 : 0;
    next[to.section] = {
      ...after,
      slots: after.slots.toSpliced(index, 0, tile),
    };
  }
  return next;
}
