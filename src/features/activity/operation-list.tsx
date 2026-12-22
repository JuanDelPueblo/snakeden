import { cn } from "cn";
import {
  CircleCheckIcon,
  CircleSlashIcon,
  CircleXIcon,
  HistoryIcon,
} from "lucide-react";
import { useState } from "react";
import { Link } from "wouter";
import type { Operation } from "@/core/types.ts";
import { ExpandableRow } from "@/web/components/expandable-row.tsx";
import { EmptyState, ProblemNote } from "@/web/components/notes.tsx";
import { OperationSteps } from "@/web/components/operation-progress.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { formatDate, formatTime } from "@/web/format.ts";
import { describeResult, took } from "@/web/operations.ts";
import { targetPath } from "@/web/paths.ts";
import { Days, LoadMore } from "./days.tsx";
import { useOperationHistory } from "./operation-history.ts";

/** Every change that was made here, by day. */
export function OperationList() {
  const [failedOnly, setFailedOnly] = useState(false);
  const history = useOperationHistory(failedOnly);
  const operations = history.entries;
  return (
    <SectionCard
      title="History"
      padded={false}
      action={
        <Button
          variant="outline"
          size="sm"
          aria-pressed={failedOnly}
          onClick={() => setFailedOnly(!failedOnly)}
          className="aria-pressed:border-primary aria-pressed:bg-accent aria-pressed:text-accent-foreground"
        >
          Failed only
        </Button>
      }
    >
      {!operations && <ListSkeleton />}
      {operations?.length === 0 && !history.problem && (
        <EmptyState
          icon={<HistoryIcon />}
          title={failedOnly ? "Nothing has failed" : "Nothing has happened yet"}
        />
      )}
      <Days
        entries={operations ?? []}
        at={({ startedAt }) => startedAt}
        row={(operation) => (
          <OperationRow key={operation.id} operation={operation} />
        )}
      />
      <LoadMore {...history} />
    </SectionCard>
  );
}

function OperationRow({ operation }: { operation: Operation }) {
  const { status, title, steps, problem, startedAt, target } = operation;
  const running = status === "running";
  const step = steps.findLast((one) => one.status === "running");
  return (
    <ExpandableRow
      icon={<StatusIcon status={status} />}
      title={running ? title : describeResult(operation)}
      detail={running && step?.title}
      trailing={
        <time
          dateTime={startedAt}
          title={formatDate(startedAt)}
          className="shrink-0 text-muted-foreground"
        >
          {formatTime(startedAt)}
        </time>
      }
    >
      <div className="flex flex-col gap-3 pr-4 pb-4 pl-11">
        {problem && <ProblemNote>{problem}</ProblemNote>}
        <OperationSteps steps={steps} />
        <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground">
          {!running && operation.finishedAt && (
            <span>Took {took(operation)}</span>
          )}
          <Link
            href={targetPath(target)}
            className="font-medium text-foreground underline underline-offset-3 pointer-coarse:py-1.5"
          >
            Open {target.name}
          </Link>
        </p>
      </div>
    </ExpandableRow>
  );
}

function StatusIcon({ status }: Pick<Operation, "status">) {
  if (status === "running") return <Spinner className="text-primary" />;
  const Icon = {
    succeeded: CircleCheckIcon,
    failed: CircleXIcon,
    interrupted: CircleSlashIcon,
  }[status];
  return (
    <Icon
      aria-hidden
      className={cn(
        "size-4 shrink-0",
        status === "succeeded" ? "text-muted-foreground" : "text-warning",
      )}
    />
  );
}
