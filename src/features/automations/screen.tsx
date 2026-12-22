import { cn } from "cn";
import {
  CircleCheckIcon,
  CircleDashedIcon,
  PlayIcon,
  SearchIcon,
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
import { PageHeader } from "@/web/components/page-header.tsx";
import { RelativeTime, useNow } from "@/web/components/relative-time.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/web/components/ui/input-group.tsx";
import { formatDate, formatUpcoming } from "@/web/format.ts";
import { lastResult } from "@/web/last-result.ts";
import { useDen, useRunningOperation } from "@/web/live.ts";
import { match } from "@/web/match.ts";

const path = "/api/automations/run";
/** Fewer than this fit on a screen or two, so a search would only be in the way. */
const many = 9;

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
        match("", search, [name, description, schedule]) > 0,
    )
    // Those that need a look come first.
    .toSorted((a, b) => Number(failed(b)) - Number(failed(a)));

  return (
    <>
      <PageHeader
        title="Automations"
        actions={
          automations &&
          automations.length >= many && (
            <InputGroup className="w-[calc(100vw-2rem)] bg-card sm:w-64 pointer-coarse:h-10">
              <InputGroupAddon>
                <SearchIcon />
              </InputGroupAddon>
              <InputGroupInput
                type="search"
                aria-label="Search automations"
                placeholder="Search automations"
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                className="[&::-webkit-search-cancel-button]:opacity-60 [&::-webkit-search-cancel-button]:grayscale"
              />
            </InputGroup>
          )
        }
      />
      <div className="rounded-2xl border bg-card">
        {!found && <ListSkeleton />}
        {automations?.length === 0 && (
          <EmptyState icon={<WorkflowIcon />} title="No automations" />
        )}
        {automations && automations.length > 0 && found?.length === 0 && (
          <EmptyState
            icon={<SearchIcon />}
            title={`No automation matches "${search.trim()}"`}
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
      </div>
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
  const running = automation.running || operation !== undefined;
  const last = lastResult(automation, operations);
  const failed = !running && last?.succeeded === false;

  function run() {
    if (!disruptive) return void start.run({ id });
    confirm({
      title: `Run "${name}" now?`,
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
          <CircleCheckIcon aria-hidden className="size-4 text-primary" />
        ) : (
          <CircleDashedIcon
            aria-hidden
            className="size-4 text-muted-foreground"
          />
        )}
      </span>
      <div className="min-w-0 grow">
        <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 md:grid-cols-[minmax(0,1fr)_13rem_9rem_auto] md:gap-x-6">
          <div className="min-w-0">
            <h2 className="font-medium [overflow-wrap:anywhere]">{name}</h2>
            {description && (
              <p className="line-clamp-3 text-muted-foreground [overflow-wrap:anywhere]">
                {description}
              </p>
            )}
          </div>
          {/* On a phone the button is next to the name, and the times are below both. */}
          <Button
            variant="outline"
            disabled={running || start.pending}
            aria-label={`Run ${name}`}
            onClick={run}
            className="md:order-last"
          >
            {start.pending ? <Spinner /> : <PlayIcon />}
            Run
          </Button>
          <div className="col-span-2 flex flex-wrap gap-x-4 md:contents">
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
                  "Running now"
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
          <p className="mt-2 max-w-prose border-l-2 border-warning pl-3 whitespace-pre-line [overflow-wrap:anywhere]">
            {last.problem}
          </p>
        )}
      </div>
    </li>
  );
}

function Next({
  automation: { nextRunAt, schedule },
}: {
  automation: Automation;
}) {
  const now = useNow();
  return (
    <div className="min-w-0">
      {nextRunAt && (
        <p>
          Runs{" "}
          <time dateTime={nextRunAt} title={formatDate(nextRunAt)}>
            {formatUpcoming(Date.parse(nextRunAt), now)}
          </time>
        </p>
      )}
      {(schedule || !nextRunAt) && (
        <p
          className={cn(
            "text-muted-foreground [overflow-wrap:anywhere]",
            // A phone has no room for both, and the next time says more.
            nextRunAt && "max-md:hidden",
          )}
        >
          {schedule ?? "No schedule"}
        </p>
      )}
    </div>
  );
}
