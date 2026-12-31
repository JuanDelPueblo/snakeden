import { cn } from "cn";
import { CircleCheckIcon, TriangleAlertIcon } from "lucide-react";
import type { ReactNode } from "react";
import type { Machine, Operation } from "@/core/types.ts";
import { countPackages, PackageChanges } from "./package-changes.tsx";
import { ExpandableRow } from "@/web/components/expandable-row.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import {
  OperationIcon,
  OperationSteps,
} from "@/web/components/operation-progress.tsx";
import { TextLink } from "@/web/components/text-link.tsx";
import { formatRecoveryTime } from "@/web/format.ts";
import { took } from "@/web/operations.ts";
import { targetPath } from "@/web/paths.ts";
import {
  describeChangeOutcome,
  type RecoveryState,
} from "@/web/change-outcome.ts";

const machineKinds = new Set(["app", "vm", "automation", "backup"]);

/** The machine that a change of an app, VM, automation or backup place belongs to. */
function machineIdOf({ target }: Operation): string | undefined {
  if (machineKinds.has(target.kind)) {
    const [machineId] = target.id.split("/");
    return machineId;
  }
  if (target.kind === "config" && target.id.startsWith("agent:")) {
    return target.id.slice("agent:".length);
  }
  return undefined;
}

function metadataOf(
  operation: Operation,
  machines: Machine[] | undefined,
): string[] {
  const { target, restores, from, finishedAt, packages, automatic } = operation;
  const items: string[] = [];
  const machineId = machineIdOf(operation);
  const machine = machines?.find(({ id }) => id === machineId);
  if (machine && machine.name !== target.name) items.push(machine.name);
  if (operation.vmCopyAt)
    items.push(`Copy from ${formatRecoveryTime(operation.vmCopyAt)}`);
  if (restores) {
    const place = restores.target.slice(restores.target.indexOf("/") + 1);
    if (place) items.push(`Backup in ${place}`);
    if (restores.at)
      items.push(`Backup from ${formatRecoveryTime(restores.at)}`);
    if (restores.difference && operation.status === "succeeded")
      items.push(restores.difference);
  }
  if (from) items.push(`From ${from}`);
  if (packages) {
    if (automatic) items.push("Automatic");
    items.push(countPackages(packages.count));
  }
  if (finishedAt) items.push(`Took ${took(operation)}`);
  return items;
}

/** Recovery is stated separately from the change's own result. */
function RecoveryNote({ recovery }: { recovery: RecoveryState }) {
  const isRestored = recovery === "restored";
  const Icon = isRestored ? CircleCheckIcon : TriangleAlertIcon;
  return (
    <span
      className={cn(
        "mt-0.5 flex items-start gap-1.5 text-sm font-normal",
        isRestored ? "text-primary" : "text-warning",
      )}
    >
      <Icon aria-hidden className="mt-0.5 size-3.5 shrink-0" />
      <span>
        {isRestored ? "Previous app state restored" : "Recovery not confirmed"}
      </span>
    </span>
  );
}

/** One change in the history, with its result, recovery state and facts visible at a glance. */
export function ChangeRow({
  operation,
  machines,
  time,
}: {
  operation: Operation;
  machines: Machine[] | undefined;
  time: ReactNode;
}) {
  const { action, target, status, steps, problem, packages } = operation;
  const { headline, recovery } = describeChangeOutcome(operation);
  const running = status === "running";
  const step = steps.findLast(({ status }) => status === "running");
  const wasRemoved = action === "remove" && status === "succeeded";
  const metadata = metadataOf(operation, machines);
  return (
    <ExpandableRow
      icon={<OperationIcon status={status} />}
      title={
        <>
          <span className="block">{headline}</span>
          {recovery && <RecoveryNote recovery={recovery} />}
        </>
      }
      detail={
        (running && step) || metadata.length > 0 ? (
          <span className="flex flex-wrap gap-x-3 gap-y-0.5">
            {running && step && <span>{step.title}</span>}
            {metadata.map((item, index) => (
              <span key={`${index}-${item}`}>{item}</span>
            ))}
          </span>
        ) : undefined
      }
      trailing={time}
    >
      <div className="flex flex-col gap-3 pb-4 pl-7">
        {problem && <ProblemNote>{problem}</ProblemNote>}
        <OperationSteps steps={steps} />
        {packages && <PackageChanges packages={packages} />}
        {!wasRemoved && (
          <p className="flex flex-wrap items-center gap-x-4 gap-y-1 text-muted-foreground">
            <TextLink href={targetPath(target)} className="text-foreground">
              Open {target.name}
            </TextLink>
          </p>
        )}
      </div>
    </ExpandableRow>
  );
}
