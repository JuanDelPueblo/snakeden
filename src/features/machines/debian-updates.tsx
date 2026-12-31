import {
  CircleArrowUpIcon,
  CircleCheckIcon,
  DownloadIcon,
  PackageIcon,
} from "lucide-react";
import type { Machine, Operation, SystemUpdates } from "@/core/types.ts";
import { send } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { ExpandableRow } from "@/web/components/expandable-row.tsx";
import { List, ListRow } from "@/web/components/list.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { OperationProgress } from "@/web/components/operation-progress.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { ShowMore } from "@/web/components/show-more.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { countUpdates } from "./system-status.ts";

/** The updates that wait on a machine with its own Debian, inside the System card. */
export function DebianUpdatesSection({
  machine: { id, name },
  updates: { debian, checkedAt, problem },
  disabled,
  operation,
}: {
  machine: Machine;
  updates: SystemUpdates;
  disabled: boolean;
  operation?: Operation;
}) {
  const { count = 0, waiting = [], held = [], canInstall } = debian ?? {};
  const security = waiting.filter(({ isSecurity }) => isSecurity).length;
  const isCurrent = debian && count === 0 && held.length === 0 && !problem;
  const install = () =>
    confirm({
      title: `Install ${countUpdates(count)} on ${name}?`,
      description: "Services and apps can restart. The machine doesn't.",
      action: "Install updates",
      run: () =>
        send("/api/machines/updates/install", { id, seen: debian!.id }),
    });
  return (
    <section id="updates" aria-label="Debian updates" className="border-t">
      <div className="flex flex-col gap-4 pt-4 pb-4">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
          <div role="status" className="min-w-0">
            {(count > 0 || isCurrent) && (
              <p className="flex items-start gap-1.5 font-medium">
                {count > 0 ? (
                  <CircleArrowUpIcon
                    aria-hidden
                    className={`mt-0.5 size-4 shrink-0 ${security > 0 ? "text-warning" : "text-muted-foreground"}`}
                  />
                ) : (
                  <CircleCheckIcon
                    aria-hidden
                    className="mt-0.5 size-4 shrink-0 text-primary"
                  />
                )}
                <span className="min-w-0">
                  {count > 0
                    ? `${countUpdates(count, security === count)} available`
                    : "Debian is up to date"}
                </span>
              </p>
            )}
            {security > 0 && security < count && <p>{security} for security</p>}
            {checkedAt && (
              <p className="text-muted-foreground">
                Package list from <RelativeTime at={checkedAt} />
              </p>
            )}
          </div>
          {canInstall && count > 0 && (
            <Button disabled={disabled} focusableWhenDisabled onClick={install}>
              <DownloadIcon />
              Install updates
            </Button>
          )}
        </div>
        {problem && (
          <ProblemNote
            title={debian ? undefined : "Couldn't check for updates"}
          >
            {problem}
          </ProblemNote>
        )}
        {held.length > 0 && (
          <ProblemNote level="info">
            Debian holds back {held.join(", ")}.
          </ProblemNote>
        )}
        {operation && (
          <div className="border-t pt-4">
            <OperationProgress operation={operation} />
          </div>
        )}
      </div>
      {count > 0 && (
        <div className="border-t">
          <List>
            <ExpandableRow
              icon={
                <PackageIcon
                  aria-hidden
                  className="size-5 shrink-0 text-muted-foreground"
                />
              }
              title="Packages with an update"
            >
              <ShowMore items={waiting} limit={8} what="packages">
                {(shown) => (
                  <List label="Packages">
                    {shown.map(({ name, from, to, isSecurity }) => (
                      <ListRow
                        key={name}
                        title={name}
                        detail={`${from} to ${to}`}
                        trailing={
                          isSecurity && (
                            <span className="text-sm font-medium text-warning">
                              Security
                            </span>
                          )
                        }
                      />
                    ))}
                  </List>
                )}
              </ShowMore>
              {count > waiting.length && (
                <p className="py-3 text-muted-foreground">
                  {count - waiting.length} more
                </p>
              )}
            </ExpandableRow>
          </List>
        </div>
      )}
    </section>
  );
}
