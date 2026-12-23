import {
  ArrowRightIcon,
  CircleArrowUpIcon,
  CircleCheckIcon,
  HistoryIcon,
  RefreshCwIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import type { Machine, MachineSystem, SystemUpdates } from "@/core/types.ts";
import { send, useAction } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { List, ListRow } from "@/web/components/list.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { OperationProgress } from "@/web/components/operation-progress.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { useMachineChange } from "./changes.ts";

/** What waits for the system of a machine, and the way back from the last update. */
export function UpdatesCard({
  machine,
  system,
  seen,
}: {
  machine: Machine;
  system: MachineSystem;
  seen: ReactNode;
}) {
  const { id, name } = machine;
  const { updates, previous } = system;
  const { outdated, isClosed, isBusy, changeOf } = useMachineChange(machine);
  const check = useAction("/api/machines/updates/check");
  const install = useAction("/api/machines/updates/install");
  const operation = changeOf("install-update", "go-back");
  const isWaiting = isBusy || check.pending || install.pending;
  const available = updates?.available;

  return (
    <SectionCard title="System updates" description={seen} padded={false}>
      <div className="flex flex-col gap-4 px-4 pt-1 pb-4">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
          <div role="status" className="min-w-0">
            <Summary updates={updates} />
            {updates?.checkedAt && (
              <p className="text-muted-foreground">
                Checked <RelativeTime at={updates.checkedAt} />
              </p>
            )}
          </div>
          <div className="flex flex-wrap gap-2 *:grow *:basis-28 @lg:*:grow-0 @lg:*:basis-auto">
            <Button
              variant="outline"
              disabled={outdated !== undefined || isWaiting}
              focusableWhenDisabled
              onClick={() => check.run({ id })}
            >
              {check.pending ? <Spinner /> : <RefreshCwIcon />}
              Check for updates
            </Button>
            {available && (
              <Button
                disabled={isClosed || isWaiting}
                focusableWhenDisabled
                onClick={() => install.run({ id, seen: available.id })}
              >
                <CircleArrowUpIcon />
                Install update
              </Button>
            )}
          </div>
        </div>
        {/* What went wrong before it went silent helps nobody now. */}
        {updates?.problem && !outdated && (
          <ProblemNote title="Couldn't check for updates">
            {updates.problem}
          </ProblemNote>
        )}
        {operation && (
          <div className="border-t pt-4">
            <OperationProgress operation={operation} />
          </div>
        )}
      </div>
      {previous && (
        <div className="border-t">
          <List>
            <ListRow
              icon={
                <HistoryIcon
                  aria-hidden
                  className="size-5 shrink-0 text-muted-foreground"
                />
              }
              title="Previous system"
              detail={previous.name}
              actions={
                <Button
                  size="sm"
                  variant="outline"
                  aria-label={`Go back to ${previous.name}`}
                  disabled={isClosed || isWaiting}
                  focusableWhenDisabled
                  onClick={() =>
                    confirm({
                      title: `Go back to ${previous.name} on ${name}?`,
                      description: "This takes effect with the next restart.",
                      action: "Go back",
                      run: () =>
                        send("/api/machines/go-back", {
                          id,
                          seen: previous.id,
                        }),
                    })
                  }
                >
                  Go back
                </Button>
              }
            />
          </List>
        </div>
      )}
    </SectionCard>
  );
}

function Summary({ updates = {} }: { updates?: SystemUpdates }) {
  const { available, checkedAt } = updates;
  if (!available) {
    return checkedAt ? (
      <p className="flex items-center gap-1.5 font-medium">
        <CircleCheckIcon aria-hidden className="size-4 text-primary" />
        Up to date
      </p>
    ) : (
      <p className="font-medium">Not checked yet</p>
    );
  }
  const { from, to } = available;
  return (
    <p className="flex items-start gap-1.5 font-medium">
      <CircleArrowUpIcon
        aria-hidden
        className="mt-0.5 size-4 shrink-0 text-primary"
      />
      <span className="flex min-w-0 flex-wrap items-center gap-x-1.5">
        New version
        <span className="inline-flex min-w-0 flex-wrap items-center gap-x-1.5 font-normal text-muted-foreground [overflow-wrap:anywhere]">
          {from}
          {from && (
            <ArrowRightIcon
              role="img"
              aria-label="to"
              aria-hidden={undefined}
              className="size-3.5 shrink-0"
            />
          )}
          {to}
        </span>
      </span>
    </p>
  );
}
