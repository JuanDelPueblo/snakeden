import type { ReactNode } from "react";
import { describeChange, describeChangeHere } from "@/core/change-words.ts";
import type { Operation } from "@/core/types.ts";
import { ExpandableRow } from "@/web/components/expandable-row.tsx";
import { RowTime } from "@/web/components/list.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import {
  OperationIcon,
  OperationSteps,
} from "@/web/components/operation-progress.tsx";
import { TextLink } from "@/web/components/text-link.tsx";
import { took } from "@/web/operations.ts";
import { targetPath } from "@/web/paths.ts";

/** A change in a list of changes. It opens to show its steps and what went wrong. */
export function OperationRow({
  operation,
  time,
  isHere = false,
}: {
  operation: Operation;
  time: ReactNode;
  /** Set on the page of what was changed, which doesn't have to be named there. */
  isHere?: boolean;
}) {
  const { status, steps, problem, finishedAt, target } = operation;
  const running = status === "running";
  // Its page is gone too.
  const wasRemoved = operation.action === "remove" && status === "succeeded";
  const step = steps.findLast((one) => one.status === "running");
  return (
    <ExpandableRow
      icon={<OperationIcon status={status} />}
      title={isHere ? describeChangeHere(operation) : describeChange(operation)}
      detail={
        running && step
          ? step.title
          : operation.from && `From ${operation.from}`
      }
      trailing={<RowTime>{time}</RowTime>}
    >
      <div className="flex flex-col gap-3 pb-4 pl-7 in-data-[surface=panel]:pr-4 in-data-[surface=panel]:pl-11">
        {problem && <ProblemNote>{problem}</ProblemNote>}
        <OperationSteps steps={steps} />
        {(finishedAt || !isHere) && (
          <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground">
            {finishedAt && <span>Took {took(operation)}</span>}
            {!isHere && !wasRemoved && (
              <TextLink href={targetPath(target)} className="text-foreground">
                Open {target.name}
              </TextLink>
            )}
          </p>
        )}
      </div>
    </ExpandableRow>
  );
}
