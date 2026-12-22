import {
  ArrowRightIcon,
  CircleArrowUpIcon,
  CircleCheckIcon,
  HistoryIcon,
  PackageIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import type { Machine, MachineSystem, SystemUpdates } from "@/core/types.ts";
import { send, useAction } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { ExpandableRow } from "@/web/components/expandable-row.tsx";
import { List, ListRow } from "@/web/components/list.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { OperationProgress } from "@/web/components/operation-progress.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { useMachineChange } from "./changes.ts";
import { countUpdates } from "./words.ts";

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
  const { updates, isImage, previous } = system;
  const { outdated, isClosed, isBusy, changeOf } = useMachineChange(machine);
  const check = useAction("/api/machines/updates/check");
  const install = useAction("/api/machines/updates/install");
  const operation = changeOf("install-updates", "go-back");
  const isWaiting = isBusy || check.pending || install.pending;
  const count = updates?.count ?? 0;

  function startInstall(seen: string) {
    const body = { id, seen };
    // A new image only gets ready, while packages can stop what uses them.
    if (isImage) return void install.run(body);
    confirm({
      title: `Install ${count === 1 ? "1 update" : `${count} updates`} on ${name}?`,
      description: "Apps can stop for a moment.",
      action: count === 1 ? "Install update" : "Install updates",
      run: () => send("/api/machines/updates/install", body),
    });
  }

  return (
    <SectionCard title="System updates" description={seen} padded={false}>
      <div className="flex flex-col gap-4 px-4 pt-1 pb-4">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
          <div role="status" className="min-w-0">
            <Summary updates={updates} isImage={isImage} />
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
            {updates && count > 0 && (
              <Button
                disabled={isClosed || isWaiting}
                focusableWhenDisabled
                onClick={() => startInstall(updates.id)}
              >
                <CircleArrowUpIcon />
                {count === 1 ? "Install update" : "Install updates"}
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
      {((!isImage && count > 0) || previous) && (
        <div className="border-t">
          <List>
            {updates && !isImage && count > 0 && (
              <ExpandableRow
                icon={
                  <PackageIcon
                    aria-hidden
                    className="size-5 shrink-0 text-muted-foreground"
                  />
                }
                title="What gets updated"
              >
                <UpdateList updates={updates} />
              </ExpandableRow>
            )}
            {previous && (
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
            )}
          </List>
        </div>
      )}
    </SectionCard>
  );
}

function Summary({
  updates,
  isImage,
}: {
  updates?: SystemUpdates;
  isImage?: true;
}) {
  if (!updates || (updates.count === 0 && !updates.checkedAt)) {
    return <p className="font-medium">Not checked yet</p>;
  }
  if (updates.count === 0) {
    return (
      <p className="flex items-center gap-1.5 font-medium">
        <CircleCheckIcon aria-hidden className="size-4 text-primary" />
        Up to date
      </p>
    );
  }
  const [image] = updates.items;
  return (
    <p className="flex items-start gap-1.5 font-medium">
      <CircleArrowUpIcon
        aria-hidden
        className="mt-0.5 size-4 shrink-0 text-primary"
      />
      {isImage && image ? (
        <span className="flex min-w-0 flex-wrap items-center gap-x-1.5">
          New version
          <Versions {...image} />
        </span>
      ) : (
        countUpdates(updates)
      )}
    </p>
  );
}

function Versions({ from, to }: { from?: string; to?: string }) {
  return (
    <span className="inline-flex min-w-0 flex-wrap items-center gap-x-1.5 font-normal text-muted-foreground [overflow-wrap:anywhere]">
      {from}
      {from && to && (
        <ArrowRightIcon
          role="img"
          aria-label="to"
          aria-hidden={undefined}
          className="size-3.5 shrink-0"
        />
      )}
      {to}
    </span>
  );
}

function UpdateList({ updates: { items, count } }: { updates: SystemUpdates }) {
  return (
    <div
      // The keyboard can scroll it only when it takes the focus.
      tabIndex={0}
      role="region"
      aria-label="What gets updated"
      className="max-h-96 overflow-y-auto overscroll-contain pt-1 pr-4 pb-3 pl-12 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
    >
      <ul className="flex flex-col gap-2.5">
        {items.map((item) => (
          <li key={item.name}>
            <p className="flex flex-wrap items-center gap-x-3 [overflow-wrap:anywhere]">
              {item.name}
              {item.security && (
                <span className="inline-flex items-center gap-1 text-[0.8125rem] font-medium">
                  <ShieldAlertIcon
                    aria-hidden
                    className="size-3.5 text-primary"
                  />
                  Security
                </span>
              )}
            </p>
            <p className="text-[0.8125rem]">
              <Versions {...item} />
            </p>
          </li>
        ))}
      </ul>
      {count > items.length && (
        <p className="mt-3 text-muted-foreground">
          And {count - items.length} more
        </p>
      )}
    </div>
  );
}
