import { cn } from "cn";
import {
  CircleCheckIcon,
  CircleIcon,
  CircleSlashIcon,
  CircleXIcon,
} from "lucide-react";
import { useId, useState } from "react";
import { Button } from "@/web/components/ui/button.tsx";
import { describeChange } from "@/core/change-words.ts";
import type { Operation, OperationStep } from "@/core/types.ts";
import { ProblemNote } from "@/web/components/notes.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { formatRecoveryTime } from "@/web/format.ts";
import { took } from "@/web/operations.ts";

const words: Record<OperationStep["status"], string> = {
  waiting: "waiting",
  running: "in progress",
  succeeded: "done",
  failed: "failed",
  stopped: "stopped",
};

/** The steps of a change while it runs, and how it ended. */
export function OperationProgress({
  operation,
  collapseSuccess = false,
}: {
  operation: Operation;
  collapseSuccess?: boolean;
}) {
  const { status, steps, problem } = operation;
  return (
    <div className="flex flex-col gap-3">
      <p role="status" className="flex items-center gap-2 font-medium">
        <OperationIcon status={status} isNews />
        <span className="min-w-0">
          {describeChange(operation)}
          {status === "succeeded" && (
            <span className="font-normal text-muted-foreground">
              {" "}
              in {took(operation)}
            </span>
          )}
        </span>
      </p>
      {operation.vmCopyAt && (
        <p className="text-muted-foreground">
          Copy from {formatRecoveryTime(operation.vmCopyAt)}
        </p>
      )}
      {status === "succeeded" && operation.restores?.difference && (
        <ProblemNote title="Restored from an incomplete backup">
          {operation.restores.difference}
        </ProblemNote>
      )}
      {collapseSuccess && status === "succeeded" && steps.length > 0 ? (
        <ResultDetails steps={steps} />
      ) : (
        <OperationSteps steps={steps} />
      )}
      {/* While it runs, this says that it takes longer than expected. */}
      {problem && <ProblemNote>{problem}</ProblemNote>}
    </div>
  );
}

/** How a change went. Success is only worth a colour right after it. */
export function OperationIcon({
  status,
  isNews = false,
}: Pick<Operation, "status"> & { isNews?: boolean }) {
  if (status === "running") return <Spinner className="text-primary" />;
  const Icon = {
    succeeded: CircleCheckIcon,
    failed: CircleXIcon,
    interrupted: CircleSlashIcon,
    stopped: CircleSlashIcon,
  }[status];
  return (
    <Icon
      aria-hidden
      className={cn(
        "size-4 shrink-0",
        status === "failed" || status === "interrupted"
          ? "text-warning"
          : isNews && status === "succeeded"
            ? "text-primary"
            : "text-muted-foreground",
      )}
    />
  );
}

/** The steps alone, for a place that already names the change. */
export function OperationSteps({ steps }: Pick<Operation, "steps">) {
  if (steps.length === 0) return null;
  return (
    <ol className="flex flex-col gap-2">
      {steps.map((step, index) => (
        <li key={index} className="flex items-start gap-2">
          <StepIcon status={step.status} />
          <span
            className={cn(
              "min-w-0",
              step.status !== "running" &&
                step.status !== "failed" &&
                "text-muted-foreground",
            )}
          >
            {step.title}
            <span className="sr-only">, {words[step.status]}</span>
          </span>
        </li>
      ))}
    </ol>
  );
}

function StepIcon({ status }: { status: OperationStep["status"] }) {
  if (status === "running") return <Spinner className="mt-0.5 text-primary" />;
  const Icon = {
    waiting: CircleIcon,
    succeeded: CircleCheckIcon,
    failed: CircleXIcon,
    stopped: CircleSlashIcon,
  }[status];
  return (
    <Icon
      aria-hidden
      className={cn(
        "mt-0.5 size-4 shrink-0 text-muted-foreground",
        status === "failed" && "text-warning",
      )}
    />
  );
}

export function ResultDetails({ steps }: Pick<Operation, "steps">) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    <div className="flex flex-col items-start gap-3">
      <Button
        size="sm"
        variant="outline"
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        {open ? "Hide details" : "Show details"}
      </Button>
      <div id={id} hidden={!open} className="w-full">
        {open && <OperationSteps steps={steps} />}
      </div>
    </div>
  );
}
