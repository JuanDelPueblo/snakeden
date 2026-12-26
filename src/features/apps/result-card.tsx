import { useId, useState } from "react";
import type { App, Machine, Operation } from "@/core/types.ts";
import { Fact, Facts } from "@/web/components/facts.tsx";
import {
  OperationIcon,
  OperationSteps,
} from "@/web/components/operation-progress.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { TextLink } from "@/web/components/text-link.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { machinePath } from "@/web/paths.ts";
import { resultOf } from "./result.ts";

/** The exact result of an unsuccessful update or a return to an earlier state. */
export function ResultCard({
  app,
  machine,
  operation,
}: {
  app: App;
  machine?: Machine;
  operation: Operation;
}) {
  const machineName = machine?.name ?? app.machineId;
  const outcome = resultOf(operation, app);
  if (!outcome) return null;
  return (
    <SectionCard
      title={
        outcome.kind === "failed-update"
          ? "Update result"
          : "Earlier state result"
      }
    >
      <div className="flex flex-col gap-4">
        <p role="status" className="flex items-start gap-2 font-medium">
          <span className="mt-0.5">
            <OperationIcon status={operation.status} isNews />
          </span>
          <span className="min-w-0 [overflow-wrap:anywhere]">
            {outcome.title}
          </span>
        </p>
        <Facts>
          {outcome.kind === "failed-update" && (
            <>
              <Fact name="Update">{outcome.updateWord}</Fact>
              <Fact name="Recovery">{outcome.recoveryWord}</Fact>
            </>
          )}
          <Fact name="Machine">
            {machine ? (
              <TextLink href={machinePath(machine.id)}>{machine.name}</TextLink>
            ) : (
              machineName
            )}
          </Fact>
          <Fact name="Running version">
            {outcome.runningVersion ?? "Unknown"}
          </Fact>
          {outcome.kind === "failed-update" && outcome.failedVersion && (
            <Fact name="Failed version">{outcome.failedVersion}</Fact>
          )}
          <Fact name="Data">{outcome.data}</Fact>
        </Facts>
        {outcome.problem && (
          <p className="text-muted-foreground [overflow-wrap:anywhere]">
            {outcome.problem}
          </p>
        )}
        {outcome.steps.length > 0 && <ResultDetails steps={outcome.steps} />}
      </div>
    </SectionCard>
  );
}

function ResultDetails({
  steps,
}: {
  steps: NonNullable<ReturnType<typeof resultOf>>["steps"];
}) {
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
