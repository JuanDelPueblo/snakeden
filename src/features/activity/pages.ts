import { useEffect, useRef, useState } from "react";
import { Problem } from "@/core/drivers.ts";
import { useLoadRound } from "@/web/live.ts";

export type Page<T, Cursor> = {
  entries: T[];
  /** What to load after it. Without this, it is the last page. */
  next?: Cursor;
};

/**
 * A list that the den gives in pages. A new `version` is another list and starts again from its first
 * page. A new `revision` is the same list with changes: it loads as many pages as are on screen.
 * What is on screen stays until the answer is there, and also when a page can't be loaded.
 */
export function usePages<T, Cursor>({
  version,
  revision,
  load,
}: {
  version: string;
  revision?: number | string;
  load: (after?: Cursor) => Promise<Page<T, Cursor>>;
}) {
  const [shown, setShown] = useState<{
    version: string;
    pages: Page<T, Cursor>[];
  }>();
  const [loading, setLoading] = useState(false);
  const [problem, setProblem] = useState<{
    message: string;
    retry: () => void;
  }>();
  const round = useLoadRound();
  /** Counts the requests, because an answer that another request has overtaken is too late. */
  const newest = useRef(0);
  /** How many pages somebody has asked for, although a newer request may have overtaken the last one. */
  const wanted = useRef({ version, count: 0 });
  const pages = shown?.version === version ? shown.pages : [];
  const next = pages.at(-1)?.next;

  async function read(
    known: Page<T, Cursor>[],
    count: number,
    /** What couldn't be loaded stays said until it can, so that no skeleton comes back. */
    keepsProblem = false,
  ) {
    const asked = ++newest.current;
    wanted.current = { version, count: known.length + count };
    setLoading(true);
    if (!keepsProblem) setProblem(undefined);
    const loaded = [...known];
    try {
      do {
        loaded.push(await load(loaded.at(-1)?.next));
        if (newest.current !== asked) return;
      } while (loaded.length < count && loaded.at(-1)?.next !== undefined);
      setShown({ version, pages: loaded });
      setProblem(undefined);
    } catch (error) {
      if (newest.current !== asked) return;
      if (!(error instanceof Problem)) throw error;
      setProblem({
        message: error.message,
        retry: () => void read(known, count),
      });
    }
    setLoading(false);
  }

  const reload = useRef(() => {});
  reload.current = () => {
    const { count } = wanted.current;
    const isSame = wanted.current.version === version;
    const most = isSame ? Math.max(pages.length, count) : pages.length;
    void read([], most, isSame);
  };
  useEffect(() => {
    if (round > 0) reload.current();
  }, [version, revision, round]);

  return {
    entries:
      shown && shown.version === version
        ? pages.flatMap(({ entries }) => entries)
        : undefined,
    loading,
    problem: problem?.message,
    /** Refresh after a write, even if the live update is delayed. */
    refresh: () => reload.current(),
    /** Loads the next page, if there is one. */
    loadMore: next === undefined ? undefined : () => void read(pages, 1),
    /** Loads again what couldn't be loaded. */
    retry: () => problem?.retry(),
  };
}
