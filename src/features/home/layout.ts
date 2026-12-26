import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import type { HomeSection } from "@/core/types.ts";
import type { Tile } from "@/web/tiles.ts";

type Group = { name?: string; tiles: Tile[] };
export type PlacedTile = Tile & { id: string };
export type Section = {
  name: string;
  tiles: PlacedTile[];
  /** Preserve places for links that a disconnected machine hasn't reported yet. */
  missing?: { id: string; index: number }[];
};

const encoder = new TextEncoder();
// A bookmark key may contain a private address. Only share an opaque ID with the home den.
function idOf(tile: Tile): string {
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
    const section: Section = { name, tiles: [] };
    ids.forEach((id, index) => {
      const tile = tiles.get(id);
      if (tile) {
        section.tiles.push(tile);
        tiles.delete(id);
      } else {
        (section.missing ??= []).push({ id, index });
      }
    });
    return section;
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
    if (match) match.tiles.push(...added);
    else sections.push({ name, tiles: added });
  }
  return sections;
}

export function toLayout(sections: Section[]): HomeSection[] {
  return sections.map(({ name, tiles, missing }) => {
    const ids = tiles.map(({ id }) => id);
    for (const { id, index } of missing ?? []) ids.splice(index, 0, id);
    return { name, tiles: ids };
  });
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
    const tiles = before.tiles.slice();
    const [tile] = tiles.splice(from.tile, 1);
    next[from.section] = { ...before, tiles };
    const after = next[to.section]!;
    next[to.section] = {
      ...after,
      tiles: after.tiles.toSpliced(to.tile ?? after.tiles.length, 0, tile!),
    };
  }
  return next;
}
