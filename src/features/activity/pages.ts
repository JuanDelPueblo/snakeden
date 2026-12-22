import { useEffect, useRef, useState } from "react";
import { Problem } from "@/core/drivers.ts";

export type Page<T, Cursor> = {
  entries: T[];
  /** What to load after it. Without this, it is the last page. */
  next?: Cursor;
};

/**
 * A list that the den gives in pages. A new `version` loads it again from the start. What is on
 * screen stays until the answer is there, and also when a page can't be loaded.
 */
export function usePages<T, Cursor>({
  version,
  enabled,
  load,
}: {
  version: string;
  enabled: boolean;
  load: (after?: Cursor) => Promise<Page<T, Cursor>>;
}) {
  const [page, setPage] = useState<Page<T, Cursor>>();
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState<string>();
  /** The version that the page is about to show. Answers for an older one are too late. */
  const wanted = useRef(version);

  async function read(after?: Cursor) {
    const asked = version;
    wanted.current = asked;
    setLoading(true);
    setProblem(undefined);
    try {
      const next = await load(after);
      if (wanted.current !== asked) return;
      setPage((known) => ({
        entries:
          after === undefined
            ? next.entries
            : [...(known?.entries ?? []), ...next.entries],
        next: next.next,
      }));
    } catch (error) {
      if (wanted.current !== asked) return;
      if (!(error instanceof Problem)) throw error;
      setProblem(error.message);
    }
    setLoading(false);
  }

  const readFirst = useRef(read);
  readFirst.current = read;
  useEffect(() => {
    if (enabled) void readFirst.current();
  }, [version, enabled]);

  return {
    entries: page?.entries,
    loading,
    problem,
    /** Loads the next page, if there is one. */
    loadMore: page?.next === undefined ? undefined : () => void read(page.next),
    retry: () => void read(page?.next),
  };
}
