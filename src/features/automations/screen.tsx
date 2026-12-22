import { cn } from "cn";
import {
  CircleCheckIcon,
  CircleDashedIcon,
  PlayIcon,
  TriangleAlertIcon,
  WorkflowIcon,
} from "lucide-react";
import { useState } from "react";
import type { Automation, Operation } from "@/core/types.ts";
import { send, useAction } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { List } from "@/web/components/list.tsx";
import { EmptyState, ProblemNote } from "@/web/components/notes.tsx";
import { OperationSteps } from "@/web/components/operation-progress.tsx";
import {
  AppsOutdatedNote,
  NoneLoaded,
} from "@/web/components/outdated-note.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { RelativeTime, useNow } from "@/web/components/relative-time.tsx";
import { SearchField } from "@/web/components/search-field.tsx";
import { Card } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { formatDate, formatSchedule, formatUpcoming } from "@/web/format.ts";
import { lastResult } from "@/web/last-result.ts";
import { useDen, useRunningOperation } from "@/web/live.ts";
import { match } from "@/web/match.ts";
import { useAppsOutdated } from "@/web/problems.ts";

const path = "/api/automations/run";
/** Fewer than this fit on a screen or two, so a search would only be in the way. */
const many = 9;
const lateMs = 10 * 60_000;

export default function AutomationsScreen() {
  const automations = useDen("automations");
  const operations = useDen("operations") ?? [];
  const [search, setSearch] = useState("");

  const failed = (one: Automation) =>
    lastResult(one, operations)?.succeeded === false;
  const found = automations
    ?.filter(
      ({ name, description = "", schedule = "" }) =>
        search.trim() === "" ||
        match(search, [name, description, schedule]) > 0,
    )
    // Those that need a look come first.
    .toSorted((a, b) => Number(failed(b)) - Number(failed(a)));

  return (
    <>
      <PageHeader title="Automations" />
      {automations && automations.length >= many && (
        <div className="mb-3 flex">
          <SearchField
            label="Filter automations"
            value={search}
            onChange={setSearch}
            className="sm:max-w-72"
          />
        </div>
      )}
      {automations?.length === 0 ? (
        <NoneLoaded what="automations">
          <Card>
            <EmptyState icon={<WorkflowIcon />} title="No automations" />
          </Card>
        </NoneLoaded>
      ) : (
        <>
          <AppsOutdatedNote className="mb-3" />
          <Card>
            {!found && <ListSkeleton />}
            {found?.length === 0 && (
              <EmptyState
                icon={<WorkflowIcon />}
                title="No automations match"
                action={
                  <Button variant="outline" onClick={() => setSearch("")}>
                    Show all automations
                  </Button>
                }
              />
            )}
            {found && found.length > 0 && (
              <List label="Automations">
                {found.map((one) => (
                  <AutomationRow
                    key={one.id}
                    automation={one}
                    operations={operations}
                  />
                ))}
              </List>
            )}
          </Card>
        </>
      )}
    </>
  );
}

function AutomationRow({
  automation,
  operations,
}: {
  automation: Automation;
  operations: Operation[];
}) {
  const { id, name, description, disruptive } = automation;
  const operation = useRunningOperation(id);
  const start = useAction(path);
  const isUnreachable = useAppsOutdated() !== undefined;
  const running = automation.running || operation !== undefined;
  const last = lastResult(automation, operations);
  const failed = !running && last?.succeeded === false;

  function run() {
    if (!disruptive) return void start.run({ id });
    confirm({
      title: `Run ${name}?`,
      description,
      action: "Run automation",
      run: () => send(path, { id }),
    });
  }

  return (
    <li className="flex items-start gap-3 px-4 py-3">
      <span className="grid h-5 shrink-0 place-items-center">
        {running ? (
          <Spinner className="text-primary" />
        ) : failed ? (
          <TriangleAlertIcon aria-hidden className="size-4 text-warning" />
        ) : last ? (
          <CircleCheckIcon
            aria-hidden
            className="size-4 text-muted-foreground"
          />
        ) : (
          <CircleDashedIcon
            aria-hidden
            className="size-4 text-muted-foreground"
          />
        )}
      </span>
      <div className="min-w-0 grow">
        <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 @3xl:grid-cols-[minmax(0,1fr)_13rem_9rem_auto] @3xl:gap-x-6">
          <div className="min-w-0">
            <h2 className="font-medium [overflow-wrap:anywhere]">{name}</h2>
            {description && (
              <p className="line-clamp-3 text-muted-foreground [overflow-wrap:anywhere]">
                {description}
              </p>
            )}
          </div>
          {/* In a narrow row the button is next to the name, and the times are below both. */}
          <Button
            size="sm"
            variant="outline"
            focusableWhenDisabled
            disabled={running || start.pending || isUnreachable}
            aria-label={`Run ${name}`}
            onClick={run}
            className="@3xl:order-last"
          >
            {start.pending ? <Spinner /> : <PlayIcon />}
            Run
          </Button>
          <div className="col-span-2 flex flex-wrap gap-x-4 @3xl:contents">
            <Next automation={automation} />
            <p
              className={cn(
                "text-muted-foreground",
                failed && "font-medium text-warning",
              )}
            >
              {running ? (
                operation ? (
                  <>
                    Started <RelativeTime at={operation.startedAt} />
                  </>
                ) : (
                  "Running"
                )
              ) : last ? (
                <>
                  {failed ? "Failed" : "Finished"} <RelativeTime at={last.at} />
                </>
              ) : (
                "Hasn't run yet"
              )}
            </p>
          </div>
        </div>
        {operation && operation.steps.length > 0 && (
          <div className="mt-2.5">
            <OperationSteps steps={operation.steps} />
          </div>
        )}
        {operation?.problem && (
          <ProblemNote className="mt-2.5">{operation.problem}</ProblemNote>
        )}
        {failed && last?.problem && (
          <ProblemNote className="mt-2.5">
            <span className="whitespace-pre-line">{last.problem}</span>
          </ProblemNote>
        )}
      </div>
    </li>
  );
}

function Next({
  automation: { nextRunAt, running, schedule },
}: {
  automation: Automation;
}) {
  const now = useNow();
  // By now, something has kept it from starting, or nobody has heard that it did.
  const isLate = !running && nextRunAt && now - Date.parse(nextRunAt) > lateMs;
  return (
    <div className="min-w-0">
      {nextRunAt && (
        <p>
          {isLate ? (
            <>
              Was due <RelativeTime at={nextRunAt} />
            </>
          ) : (
            <>
              Runs{" "}
              <time dateTime={nextRunAt} title={formatDate(nextRunAt)}>
                {formatUpcoming(Date.parse(nextRunAt), now)}
              </time>
            </>
          )}
        </p>
      )}
      {(schedule || !nextRunAt) && (
        <p
          className={cn(
            "text-muted-foreground [overflow-wrap:anywhere]",
            // A narrow row has no room for both, and the next time says more.
            nextRunAt && "hidden @3xl:block",
          )}
        >
          {schedule ? formatSchedule(schedule, nextRunAt) : "No schedule"}
        </p>
      )}
    </div>
  );
}
