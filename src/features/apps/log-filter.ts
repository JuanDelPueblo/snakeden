import { useMemo } from "react";
import { type Chunk, isGap, type Line } from "./log-buffer.ts";

type Filter = {
  /** The name of the only service to show, or "" for all. */
  service: string;
  pattern?: RegExp;
  onlyMatches: boolean;
};

/** What the filter leaves of a chunk. */
type Piece = {
  key: number;
  lines: readonly Line[];
  /** The keys of the lines that the pattern finds. */
  matches: number[];
  /** The width of the longest line in characters. */
  longest: number;
};

function filterChunk(
  { key, lines }: Chunk,
  { service, pattern, onlyMatches }: Filter,
): Piece {
  const piece = { key, lines: [] as Line[], matches: [] as number[] };
  let longest = 0;
  for (const line of lines) {
    const wanted = !service || line.service === service || isGap(line);
    if (!wanted) continue;
    const matches = pattern !== undefined && line.text.search(pattern) !== -1;
    if (pattern && onlyMatches && !matches) continue;
    piece.lines.push(line);
    if (matches) piece.matches.push(line.key);
    longest = Math.max(longest, widthOf(line.text));
  }
  // Nothing that shows these lines has to draw them again when they are all still here.
  if (piece.lines.length === lines.length) return { ...piece, lines, longest };
  return { ...piece, longest };
}

/** Chinese, Japanese and Korean characters and emoji take twice the room. */
const widthOf = (text: string) =>
  /[\u1100-\uffff]/.test(text) ? text.length * 2 : text.length;

/** Keeps the result for each chunk, so that new lines cost only their own work. */
export function useFiltered(
  chunks: readonly Chunk[],
  { service, pattern, onlyMatches }: Filter,
) {
  const filter = useMemo(() => {
    const kept = new WeakMap<Chunk, Piece>();
    return (chunk: Chunk): Piece => {
      const piece =
        kept.get(chunk) ??
        filterChunk(chunk, { service, pattern, onlyMatches });
      kept.set(chunk, piece);
      return piece;
    };
  }, [service, pattern, onlyMatches]);

  return useMemo(() => {
    const pieces = chunks.map(filter).filter(({ lines }) => lines.length > 0);
    return {
      pieces,
      matches: pieces.flatMap(({ matches }) => matches),
      count: pieces.reduce((sum, { lines }) => sum + lines.length, 0),
      longest: Math.max(0, ...pieces.map(({ longest }) => longest)),
    };
  }, [chunks, filter]);
}
