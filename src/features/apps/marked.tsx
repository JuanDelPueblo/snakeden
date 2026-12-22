import { splitMatches } from "./log-text.ts";

/** A text in which everything that the pattern finds is highlighted. */
export function Marked({ text, pattern }: { text: string; pattern?: RegExp }) {
  if (!pattern) return text;
  const pieces = splitMatches(text, pattern);
  if (pieces.length === 1) return text;
  return pieces.map((piece, index) =>
    index % 2 === 1 ? (
      <mark
        key={index}
        className="rounded-xs bg-highlight text-foreground group-data-current:bg-warning group-data-current:text-background"
      >
        {piece}
      </mark>
    ) : (
      piece
    ),
  );
}
