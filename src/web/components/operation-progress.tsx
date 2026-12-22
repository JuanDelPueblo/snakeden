import { cn } from "cn";
import { CircleCheckIcon, CircleIcon, CircleXIcon } from "lucide-react";
import type { Operation, OperationStep } from "@/core/types.ts";
import { ProblemNote } from "@/web/components/notes.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { describeResult, took } from "@/web/operations.ts";

const words: Record<OperationStep["status"], string> = {
  waiting: "waiting",
  running: "in progress",
  succeeded: "done",
  failed: "failed",
};

/** The steps of a change while it runs, and how it ended. */
export function OperationProgress({ operation }: { operation: Operation }) {
  const { status, steps, title, problem } = operation;
  const running = status === "running";
  return (
    <div className="flex flex-col gap-3">
      <p role="status" className="flex items-center gap-2 font-medium">
        {running && <Spinner className="text-primary" />}
        {status === "succeeded" && (
          <CircleCheckIcon aria-hidden className="size-4 text-primary" />
        )}
        <span className="min-w-0">
          {running ? title : describeResult(operation)}
          {status === "succeeded" && (
            <span className="font-normal text-muted-foreground">
              {" "}
              in {took(operation)}
            </span>
          )}
        </span>
      </p>
      <OperationSteps steps={steps} />
      {/* While it runs, this says that it takes longer than expected. */}
      {problem && (
        <ProblemNote level={running ? "warning" : "critical"}>
          {problem}
        </ProblemNote>
      )}
    </div>
  );
}

/** The steps alone, for a place that already names the change. */
export function OperationSteps({ steps }: Pick<Operation, "steps">) {
  if (steps.length === 0) return null;
  return (
    <ol className="flex flex-col gap-2 pl-0.5">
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
  }[status];
  return (
    <Icon
      aria-hidden
      className={cn(
        "mt-0.5 size-4 shrink-0 text-muted-foreground",
        status === "failed" && "text-destructive",
      )}
    />
  );
}
