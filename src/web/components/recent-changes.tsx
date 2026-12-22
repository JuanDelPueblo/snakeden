import { useEffect, useState } from "react";
import type { Operation, TargetKind } from "@/core/types.ts";
import { load } from "@/web/api.ts";
import { List } from "@/web/components/list.tsx";
import { OperationRow } from "@/web/components/operation-row.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { useDen, useRunningOperation } from "@/web/live.ts";

const shownCount = 5;

/** What was last done to an app or a VM. It keeps its place while it loads, so that nothing jumps. */
export function RecentChanges({ kind, id }: { kind: TargetKind; id: string }) {
  const operations = useRecentOperations(kind, id);
  return (
    <SectionCard title="Recent changes" padded={false}>
      {!operations && <ListSkeleton rows={2} />}
      {operations?.length === 0 && (
        <p className="px-4 pt-1 pb-4 text-muted-foreground">No changes yet</p>
      )}
      {operations && operations.length > 0 && (
        <List>
          {operations.map((operation) => (
            <OperationRow
              key={operation.id}
              operation={operation}
              time={<RelativeTime at={operation.startedAt} />}
              isHere
            />
          ))}
        </List>
      )}
    </SectionCard>
  );
}

/**
 * The last finished changes of one thing, newest first. The live state holds only the newest changes
 * of everything, so the older ones come from the history.
 */
function useRecentOperations(
  kind: TargetKind,
  id: string,
): Operation[] | undefined {
  const live = useDen("operations") ?? [];
  const [older, setOlder] = useState<Operation[]>();

  useEffect(() => {
    const leaving = new AbortController();
    load<{ operations: Operation[] }>(
      `/api/operations?${new URLSearchParams({ kind, target: id })}`,
      leaving.signal,
    )
      .then(({ operations }) => setOlder(operations.slice(0, shownCount)))
      .catch(() => {
        // Without a connection, the live state has to do.
        if (!leaving.signal.aborted) setOlder([]);
      });
    return () => leaving.abort();
  }, [kind, id]);

  if (!older) return undefined;
  const known = new Map<string, Operation>();
  // An operation that was running when the history came is finished in the live state.
  for (const operation of [...older, ...live]) {
    const { target, status } = operation;
    if (target.kind !== kind || target.id !== id) continue;
    if (status === "running") known.delete(operation.id);
    else known.set(operation.id, operation);
  }
  return [...known.values()]
    .sort((a, b) => (a.id < b.id ? 1 : -1))
    .slice(0, shownCount);
}

/** How a change ended that this page saw running. */
export function useResult(targetId: string): Operation | undefined {
  const running = useRunningOperation(targetId);
  const [watched, setWatched] = useState<string>();
  if (running && running.id !== watched) setWatched(running.id);
  return useDen("operations")?.find(
    ({ id, target, status }) =>
      id === watched && target.id === targetId && status !== "running",
  );
}
