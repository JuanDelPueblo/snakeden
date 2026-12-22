import type { ReactNode } from "react";
import { ProblemNote } from "@/web/components/notes.tsx";
import { useNow } from "@/web/components/relative-time.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { formatDay } from "@/web/format.ts";

/** Entries that are already in order, with a heading for each day. */
export function Days<T>({
  entries,
  at,
  row,
}: {
  entries: T[];
  /** The moment of an entry, as an ISO date. */
  at: (entry: T) => string;
  row: (entry: T) => ReactNode;
}) {
  const now = useNow();
  const days = Object.entries(
    Object.groupBy(entries, (entry) => formatDay(Date.parse(at(entry)), now)),
  );
  return days.map(([day, dayEntries = []]) => (
    <section key={day} aria-label={day}>
      <h3 className="border-y border-border/70 bg-muted/50 px-4 py-1 text-xs font-medium text-muted-foreground">
        {day}
      </h3>
      <ul className="divide-y divide-border/70">{dayEntries.map(row)}</ul>
    </section>
  ));
}

/** The end of a list that comes in pages. */
export function LoadMore({
  loading,
  problem,
  loadMore,
  retry,
}: {
  loading: boolean;
  problem?: string;
  loadMore?: () => void;
  retry: () => void;
}) {
  if (problem) {
    return (
      <div role="alert" className="px-4 py-3">
        <ProblemNote
          action={
            <Button variant="outline" size="sm" onClick={retry}>
              Try again
            </Button>
          }
        >
          {problem}
        </ProblemNote>
      </div>
    );
  }
  if (!loadMore) return null;
  return (
    <div className="border-t px-4 pt-2 pb-1">
      <Button
        variant="ghost"
        className="w-full"
        disabled={loading}
        onClick={loadMore}
      >
        {loading && <Spinner />}
        Show older
      </Button>
    </div>
  );
}
