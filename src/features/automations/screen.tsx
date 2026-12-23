import { cn } from "cn";
import {
  ChevronDownIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  PlayIcon,
  SquareIcon,
  TriangleAlertIcon,
  WorkflowIcon,
} from "lucide-react";
import { useId, useState } from "react";
import { newestTag } from "@/config/source.ts";
import type { Automation, Operation, Project } from "@/core/types.ts";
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
import { TextLink } from "@/web/components/text-link.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import {
  formatDate,
  formatDuration,
  formatSchedule,
  formatUpcoming,
} from "@/web/format.ts";
import { lastResult } from "@/web/last-result.ts";
import { useDen, useRunningOperation } from "@/web/live.ts";
import { match } from "@/web/match.ts";
import { appPath } from "@/web/paths.ts";
import { useAppsOutdated } from "@/web/problems.ts";
import { RunLog } from "./log.tsx";

const path = "/api/automations/run";
/** Fewer than this fit on a screen or two, so a search would only be in the way. */
const many = 9;
const lateMs = 10 * 60_000;

export default function AutomationsScreen() {
  const automations = useDen("automations");
  const operations = useDen("operations") ?? [];
  const [search, setSearch] = useState("");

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
  const { canStop, hasLog, problem, builds } = automation;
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
        <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 @3xl:grid-cols-[minmax(0,1fr)_13rem_9rem_6rem] @3xl:gap-x-6">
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
          {running && canStop ? (
            <Button
              size="sm"
              variant="outline"
              focusableWhenDisabled
              disabled={stop.pending || isUnreachable}
              aria-label={`Stop ${name}`}
              onClick={() => stop.run({ id })}
              className="justify-self-end @3xl:order-last"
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
              className="justify-self-end @3xl:order-last"
            >
              {start.pending ? <Spinner /> : <PlayIcon />}
              Run now
            </Button>
          )}
          <div className="col-span-2 flex flex-wrap gap-x-4 @3xl:contents">
            <Next automation={automation} />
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

/** "sam/notes" for a repo at GitHub, and otherwise its address. */
const nameOf = ({ repo }: Project) =>
  repo.replace(/^https:\/\/(github\.com\/)?/, "").replace(/\.git$/, "");

const newsOf = (project: Project) =>
  project.ref === newestTag
    ? `When ${nameOf(project)} has a new version`
    : `When ${nameOf(project)} has something new on ${project.ref}`;

function Next({
  automation: { nextRunAt, running, schedule, waitsFor },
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
          {schedule
            ? formatSchedule(schedule, nextRunAt)
            : waitsFor
              ? newsOf(waitsFor)
              : "Only when you run it"}
        </p>
      )}
    </div>
  );
}
