import { cn } from "cn";
import {
  ChevronDownIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleOffIcon,
  PlayIcon,
  PlusIcon,
  SquareIcon,
  TriangleAlertIcon,
  WorkflowIcon,
} from "lucide-react";
import { useId, useState } from "react";
import { Link } from "wouter";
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
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { SearchField } from "@/web/components/search-field.tsx";
import { Card } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { TextLink } from "@/web/components/text-link.tsx";
import { Button, buttonVariants } from "@/web/components/ui/button.tsx";
import { formatDuration } from "@/web/format.ts";
import { lastResult } from "@/web/last-result.ts";
import { useDen, useRunningOperation } from "@/web/live.ts";
import { match } from "@/web/match.ts";
import { addAutomationPath, appPath } from "@/web/paths.ts";
import { useAppsOutdated } from "@/web/problems.ts";
import { AutomationMenu, canEdit } from "./actions.tsx";
import { RunLog } from "./log.tsx";
import { NextRunText } from "./next-run.tsx";

const path = "/api/automations/run";
/** Fewer than this fit on a screen or two, so a search would only be in the way. */
const many = 9;

export default function AutomationsScreen() {
  const automations = useDen("automations");
  const operations = useDen("operations") ?? [];
  const [search, setSearch] = useState("");
  const add = useDen("apps")?.some(canEdit) && (
    <Link href={addAutomationPath()} className={cn(buttonVariants())}>
      <PlusIcon />
      Add automation
    </Link>
  );

  const failed = (one: Automation) => hasFailed(lastResult(one, operations));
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
      <PageHeader
        title="Automations"
        // The empty list has the button itself.
        actions={automations?.length !== 0 && add}
      />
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
            <EmptyState
              icon={<WorkflowIcon />}
              title="No automations"
              action={add}
            />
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

const hasFailed = (last: Automation["lastRun"]) =>
  last !== undefined && !last.succeeded && !last.stopped;

function AutomationRow({
  automation,
  operations,
}: {
  automation: Automation;
  operations: Operation[];
}) {
  const { id, name, shortName = name, description, disruptive } = automation;
  const { canStop, hasLog, problem, builds, isOff } = automation;
  const logId = useId();
  const [showsLog, setShowsLog] = useState(false);
  const operation = useRunningOperation(id);
  const start = useAction(path);
  const stop = useAction("/api/automations/stop");
  const isUnreachable = useAppsOutdated() !== undefined;
  const running = automation.running || operation !== undefined;
  const last = lastResult(automation, operations);
  const failed = !running && hasFailed(last);
  const tookMs = last?.startedAt
    ? Date.parse(last.at) - Date.parse(last.startedAt)
    : undefined;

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
        ) : isOff ? (
          <CircleOffIcon aria-hidden className="size-4 text-muted-foreground" />
        ) : last?.succeeded ? (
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
        <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 @3xl:grid-cols-[minmax(0,1fr)_13rem_9rem_9rem] @3xl:gap-x-6">
          <div className="min-w-0">
            <h2 className="font-medium [overflow-wrap:anywhere]">
              {shortName}
            </h2>
            <Whose automation={automation} />
            {description && (
              <p className="line-clamp-3 text-muted-foreground [overflow-wrap:anywhere]">
                {description}
              </p>
            )}
          </div>
          {/* In a narrow row the button is next to the name, and the times are below both. */}
          <div className="flex items-start gap-1.5 justify-self-end @3xl:order-last">
            {running && canStop ? (
              <Button
                size="sm"
                variant="outline"
                focusableWhenDisabled
                disabled={stop.pending || isUnreachable}
                aria-label={`Stop ${name}`}
                onClick={() => stop.run({ id })}
              >
                {stop.pending ? <Spinner /> : <SquareIcon />}
                Stop
              </Button>
            ) : (
              <Button
                size="sm"
                variant="outline"
                focusableWhenDisabled
                disabled={running || start.pending || isUnreachable}
                aria-label={`Run now: ${name}`}
                onClick={run}
              >
                {start.pending ? <Spinner /> : <PlayIcon />}
                Run now
              </Button>
            )}
            <AutomationMenu
              automation={automation}
              disabled={running || isUnreachable}
            />
          </div>
          <div className="col-span-2 flex flex-wrap gap-x-4 @3xl:contents">
            <NextRunText automation={automation} />
            <div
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
                  {failed ? "Failed" : last.stopped ? "Stopped" : "Finished"}{" "}
                  <RelativeTime at={last.at} />
                  {tookMs !== undefined && (
                    <span className="block font-normal text-muted-foreground">
                      Took {formatDuration(tookMs)}
                    </span>
                  )}
                </>
              ) : (
                "Hasn't run yet"
              )}
            </div>
          </div>
        </div>
        {operation && operation.steps.length > 0 && (
          <div className="mt-2.5">
            <OperationSteps steps={operation.steps} />
          </div>
        )}
        {builds?.newest && (
          <p className="mt-1 text-muted-foreground [overflow-wrap:anywhere]">
            Last built: {builds.newest}
          </p>
        )}
        {problem && <ProblemNote className="mt-2.5">{problem}</ProblemNote>}
        {operation?.problem && (
          <ProblemNote className="mt-2.5">{operation.problem}</ProblemNote>
        )}
        {failed && last?.problem && (
          <ProblemNote className="mt-2.5">
            <span className="whitespace-pre-line">{last.problem}</span>
          </ProblemNote>
        )}
        {hasLog && (last || running) && (
          <div className="mt-2">
            <Button
              size="sm"
              variant="ghost"
              aria-expanded={showsLog}
              aria-controls={logId}
              aria-label={`${showsLog ? "Hide" : "Show"} log of ${name}`}
              onClick={() => setShowsLog(!showsLog)}
              className="-ml-2.5"
            >
              <ChevronDownIcon
                className={cn("transition-transform", showsLog && "rotate-180")}
              />
              {showsLog ? "Hide log" : "Show log"}
            </Button>
            <div id={logId} hidden={!showsLog} className="mt-1.5">
              {showsLog && (
                <RunLog
                  id={id}
                  name={name}
                  running={running}
                  ranAt={last?.at}
                />
              )}
            </div>
          </div>
        )}
      </div>
    </li>
  );
}

/** The app that it belongs to, and the machine that does it. */
function Whose({ automation: { appId } }: { automation: Automation }) {
  const app = useDen("apps")?.find(({ id }) => id === appId);
  const machines = useDen("machines") ?? [];
  if (!app) return null;
  const machine = machines.find(({ id }) => id === app.machineId);
  return (
    <p className="text-muted-foreground [overflow-wrap:anywhere]">
      <TextLink href={appPath(app.id)}>{app.name}</TextLink>
      {machine && ` on ${machine.name}`}
    </p>
  );
}
