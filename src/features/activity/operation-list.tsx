import { CloudOffIcon, HistoryIcon } from "lucide-react";
import { useState } from "react";
import { FilterButton } from "@/web/components/filter-button.tsx";
import { EmptyState } from "@/web/components/notes.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { useIsLost } from "@/web/connection-note.tsx";
import { useDen } from "@/web/live.ts";
import { ChangeRow } from "./change-row.tsx";
import { ClockTime, Days, LoadMore } from "./days.tsx";
import { useOperationHistory } from "./operation-history.ts";

/** Every change that was made here, by day. */
export function OperationList() {
  const [failedOnly, setFailedOnly] = useState(false);
  const history = useOperationHistory(failedOnly);
  const machines = useDen("machines");
  const operations = history.entries;
  const isLost = useIsLost();
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 pt-3 pb-3">
        <FilterButton pressed={failedOnly} onChange={setFailedOnly}>
          Failed only
        </FilterButton>
        <span className="text-sm text-muted-foreground">Newest first</span>
      </div>
      {!operations && !isLost && <ListSkeleton />}
      {!operations && isLost && (
        <EmptyState icon={<CloudOffIcon />} title="Changes need a connection" />
      )}
      {operations?.length === 0 && !history.problem && (
        <EmptyState
          icon={<HistoryIcon />}
          title={failedOnly ? "No failed changes" : "No changes yet"}
        />
      )}
      <Days
        entries={operations ?? []}
        at={({ startedAt }) => startedAt}
        row={(operation) => (
          <ChangeRow
            key={operation.id}
            operation={operation}
            machines={machines}
            time={<ClockTime at={operation.startedAt} />}
          />
        )}
      />
      <LoadMore {...history} />
    </>
  );
}
