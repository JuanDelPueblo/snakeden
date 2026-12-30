import { useEffect, useState } from "react";
import type { Operation, TargetKind } from "@/core/types.ts";
import { load } from "@/web/api.ts";
import { List } from "@/web/components/list.tsx";
import { OperationRow } from "@/web/components/operation-row.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ShowMore } from "@/web/components/show-more.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { useIsLost } from "@/web/connection-note.tsx";
import { useDen, useLoadRound, useRunningOperation } from "@/web/live.ts";

const shownCount = 5;

/** What was last done to an app or a VM. It keeps its place while it loads, so that nothing jumps. */
export function RecentChanges({ kind, id }: { kind: TargetKind; id: string }) {
  const { operations, isMissing } = useRecentOperations(kind, id);
  return (
    <SectionCard title="Recent changes" padded={false}>
      {!operations && !isMissing && <ListSkeleton rows={2} />}
      {!operations && isMissing && (
        <p className="pt-3 pb-4 text-muted-foreground">
          The changes couldn't be loaded
        </p>
      )}
      {operations?.length === 0 && (
        <p className="pt-3 pb-4 text-muted-foreground">No changes yet</p>
      )}
      {operations && operations.length > 0 && (
        <ShowMore
          items={operations}
          what="changes"
          limit={kind === "app" ? 2 : shownCount}
        >
          {(shown) => (
            <List>
              {shown.map((operation) => (
                <OperationRow
                  key={operation.id}
                  operation={operation}
                  time={<RelativeTime at={operation.startedAt} />}
                  isHere
                />
              ))}
            </List>
          )}
        </ShowMore>
      )}
    </SectionCard>
  );
}

/**
 * The last finished changes of one thing, newest first. The live state holds only the newest changes
 * of everything, so the older ones come from the history.
 */
function useRecentOperations(kind: TargetKind, id: string) {
  const live = useDen("operations") ?? [];
  const round = useLoadRound();
  const isLost = useIsLost();
  const [older, setOlder] = useState<Operation[]>();
  const [failed, setFailed] = useState(false);
  const isMissing = !older && (failed || isLost);

  useEffect(() => {
    if (round === 0) return;
    const leaving = new AbortController();
    load<{ operations: Operation[] }>(
      `/api/operations?${new URLSearchParams({ kind, target: id })}`,
      leaving.signal,
    )
      .then(({ operations }) => {
        setOlder(operations.slice(0, shownCount));
        // Until here, what was said before stays, so that no skeleton comes back.
        setFailed(false);
      })
      .catch(() => {
        if (!leaving.signal.aborted) setFailed(true);
      });
    return () => leaving.abort();
  }, [kind, id, round]);

  const known = new Map<string, Operation>();
  // An operation that was running when the history came is finished in the live state.
  for (const operation of [...(older ?? []), ...live]) {
    const { target, status } = operation;
    if (target.kind !== kind || target.id !== id) continue;
    if (status === "running") known.delete(operation.id);
    else known.set(operation.id, operation);
  }
  const operations = [...known.values()]
    .sort((a, b) => (a.id < b.id ? 1 : -1))
    .slice(0, shownCount);
  // Without the older ones, the live state has to do. But "none" would only be a guess then.
  const isKnown = older || (isMissing && operations.length > 0);
  return { operations: isKnown ? operations : undefined, isMissing };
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
