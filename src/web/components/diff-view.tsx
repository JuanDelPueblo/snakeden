import { cn } from "cn";
import { useState } from "react";
import { Button } from "@/web/components/ui/button.tsx";
import { type DiffLine, fold } from "@/web/diff.ts";

/**
 * What gets added and removed, line by line. Every line starts with its sign, and long ones wrap
 * under their own start, so that nothing has to be scrolled sideways on a phone.
 */
export function DiffView({ lines }: { lines: DiffLine[] }) {
  const [whole, setWhole] = useState(false);
  const folded = fold(lines);
  const shown = folded && !whole ? folded.lines : lines;
  return (
    <div className="overflow-hidden rounded-xl border bg-background">
      <div className="py-1 font-mono text-xs/5">
        {shown.map((line, index) => (
          <Line key={index} line={line} />
        ))}
      </div>
      {folded && (
        <Button
          variant="ghost"
          aria-expanded={whole}
          onClick={() => setWhole(!whole)}
          className="w-full rounded-none border-t border-t-border text-muted-foreground"
        >
          {whole
            ? "Show less"
            : folded.hidden > 0
              ? `Show ${folded.hidden} more lines`
              : "Show the whole lines"}
        </Button>
      )}
    </div>
  );
}

function Line({ line: { kind, text, differs } }: { line: DiffLine }) {
  if (kind === "file") {
    return (
      <div className="px-3 pt-1 pb-1.5 font-sans font-medium text-muted-foreground [overflow-wrap:anywhere] not-first:mt-1 not-first:border-t not-first:pt-2">
        {text}
      </div>
    );
  }
  if (kind === "gap") {
    return (
      <div className="px-3 text-muted-foreground select-none">
        <span aria-hidden>⋯</span>
        <span className="sr-only">Lines without a change are left out</span>
      </div>
    );
  }
  const added = kind === "add";
  const removed = kind === "remove";
  return (
    <div
      className={cn(
        "flex gap-2 px-3",
        added && "bg-accent",
        removed && "bg-destructive-surface",
      )}
    >
      <span
        aria-hidden
        className={cn(
          "w-2 shrink-0 font-bold select-none",
          added && "text-primary",
          removed && "text-destructive",
        )}
      >
        {added ? "+" : removed ? "−" : ""}
      </span>
      {(added || removed) && (
        <span className="sr-only">{added ? "Added: " : "Removed: "}</span>
      )}
      <span
        className={cn(
          "min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]",
          kind === "same" && "text-muted-foreground",
        )}
      >
        {differs ? (
          <>
            {text.slice(0, differs[0])}
            <span
              className={cn(
                "rounded-xs font-semibold",
                added ? "bg-primary/20" : "bg-destructive/20",
              )}
            >
              {text.slice(...differs)}
            </span>
            {text.slice(differs[1])}
          </>
        ) : (
          text || " "
        )}
      </span>
    </div>
  );
}
