import { type ReactNode, useState } from "react";
import type { Operation } from "@/core/types.ts";
import { Facts } from "@/web/components/facts.tsx";
import { OperationProgress } from "@/web/components/operation-progress.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";

/** How an app, a VM or the system of a machine is, what can be done with it, what is being done, and a few facts. */
export function StateCard({
  id,
  title = "State",
  description,
  state,
  actions,
  note,
  operation,
  facts,
}: {
  /** What an address ends with to lead here. */
  id?: string;
  title?: string;
  description?: ReactNode;
  /** One or more `StateBadge`. */
  state: ReactNode;
  /** Buttons. */
  actions?: ReactNode;
  /** What to know before doing anything. */
  note?: ReactNode;
  /** The change that runs now, or the one that ended while the person was here. */
  operation?: Operation;
  /** `Fact` entries. */
  facts: ReactNode;
}) {
  return (
    <SectionCard
      variant="panel"
      id={id}
      title={title}
      description={description}
    >
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            {state}
          </div>
          {actions && (
            <div className="flex flex-wrap gap-2 *:grow *:basis-28 @lg:*:grow-0 @lg:*:basis-auto">
              {actions}
            </div>
          )}
        </div>
        {note}
        {operation && (
          <div className="border-t pt-4">
            <OperationProgress operation={operation} />
          </div>
        )}
        <div className="border-t pt-3">
          <Facts>{facts}</Facts>
        </div>
      </div>
    </SectionCard>
  );
}

/**
 * The buttons stay where they are while something changes, although it offers nothing in the middle of
 * that. Otherwise the page would jump and the keyboard would lose its place.
 */
export function useSteadyActions<Action extends string>(
  actions: Action[],
  isChanging: boolean,
): Action[] {
  const [last, setLast] = useState(actions);
  if (isChanging) return actions.length > 0 ? actions : last;
  if (String(actions) !== String(last)) setLast(actions);
  return actions;
}
