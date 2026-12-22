import { useEffect, useState } from "react";
import type { Operation } from "@/core/types.ts";
import { useDen } from "@/web/live.ts";

const shownCount = 5;

/**
 * The last finished changes of an app, newest first. The live state holds only the newest changes of
 * everything, so the older ones come from the history.
 */
export function useRecentOperations(appId: string): Operation[] {
  const live = useDen("operations") ?? [];
  const [older, setOlder] = useState<Operation[]>([]);

  useEffect(() => {
    const leaving = new AbortController();
    fetch(`/api/operations?kind=app&target=${encodeURIComponent(appId)}`, {
      signal: leaving.signal,
    })
      .then(async (response) => {
        if (!response.ok) return;
        const { operations } = (await response.json()) as {
          operations: Operation[];
        };
        setOlder(operations.slice(0, shownCount));
      })
      // Without a connection, the live state has to do.
      .catch(() => {});
    return () => leaving.abort();
  }, [appId]);

  const known = new Map<string, Operation>();
  // An operation that was running when the history came is finished in the live state.
  for (const operation of [...older, ...live]) {
    const { id, target, status } = operation;
    if (target.kind !== "app" || target.id !== appId) continue;
    if (status === "running") known.delete(id);
    else known.set(id, operation);
  }
  return [...known.values()]
    .sort((a, b) => (a.id < b.id ? 1 : -1))
    .slice(0, shownCount);
}
