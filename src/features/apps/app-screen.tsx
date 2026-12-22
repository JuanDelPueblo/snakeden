import { cn } from "cn";
import {
  ArrowUpRightIcon,
  CircleArrowUpIcon,
  CircleCheckIcon,
  CircleXIcon,
  ScrollTextIcon,
} from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { Link, useLocation, useParams, useSearchParams } from "wouter";
import type { App, AppAction, Machine, Operation } from "@/core/types.ts";
import { AppIcon } from "@/web/components/app-icon.tsx";
import { List, ListRow } from "@/web/components/list.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { OperationProgress } from "@/web/components/operation-progress.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { StateBadge } from "@/web/components/state-badge.tsx";
import { Button, buttonVariants } from "@/web/components/ui/button.tsx";
import { Skeleton } from "@/web/components/ui/skeleton.tsx";
import { formatBytes } from "@/web/format.ts";
import { useDen, useRunningOperation } from "@/web/live.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";
import { took } from "@/web/operations.ts";
import { appPath, machinePath } from "@/web/paths.ts";
import { actionWords, useAppChange, wordsFor } from "./actions.ts";
import { readImage, serviceRows } from "./describe.ts";
import { LogPanel } from "./log-panel.tsx";
import { useRecentOperations } from "./recent-operations.ts";

export default function AppScreen() {
  const { machine, name } = useParams<{ machine: string; name: string }>();
  const id = `${machine}/${name}`;
  const app = useDen("apps")?.find((one) => one.id === id);
  const known = useDen("apps") !== undefined;
  const [lastName, setLastName] = useState({ id, name: "" });
  if (app && (lastName.id !== id || lastName.name !== app.name)) {
    setLastName({ id, name: app.name });
  }

  if (app) return <AppPage key={id} app={app} />;
  if (!known) {
    return (
      <>
        <div className="mt-9 mb-5 flex items-center gap-3" aria-hidden>
          <Skeleton className="size-12 rounded-xl" />
          <Skeleton className="h-6 w-40" />
        </div>
        <CardSkeleton />
      </>
    );
  }
  return (
    <NotFoundScreen
      title={
        lastName.id === id && lastName.name
          ? `${lastName.name} is gone`
          : "App not found"
      }
      back={{ href: "/apps", label: "Go to Apps" }}
    />
  );
}

function AppPage({ app }: { app: App }) {
  const machine = useDen("machines")?.find(({ id }) => id === app.machineId);
  const operations = useRecentOperations(app.id);
  const result = useResult(app.id);
  const logs = useLogsInAddress(app.id);
  const logsButton = useRef<HTMLButtonElement>(null);
  const [main, ...others] = app.links.filter(({ tile }) => !tile);
  const rows = serviceRows(app);
  // A single service has nothing to add to what the first card says.
  const showsServices =
    rows.length > 1 ||
    rows.some(
      ({ part, service }) => part || (service && service.state !== app.state),
    );
  const services = showsServices && <ServicesCard rows={rows} />;
  const recent = operations.length > 0 && (
    <RecentCard operations={operations} shownAbove={result?.id} />
  );
  const aside = recent || services;

  return (
    <div className="@container">
      <PageHeader
        title={app.name}
        icon={<AppIcon name={app.name} src={app.icon} size="lg" />}
        description={app.description}
        back={{ href: "/apps", label: "Apps" }}
        actions={
          <>
            {main && (
              <OutsideLink href={main.url} look="default">
                Open app
              </OutsideLink>
            )}
            {others.map(({ url, label }) => (
              <OutsideLink key={url} href={url} look="outline">
                {label}
              </OutsideLink>
            ))}
            <Button
              ref={logsButton}
              variant="outline"
              aria-expanded={logs.open}
              onClick={logs.toggle}
            >
              <ScrollTextIcon />
              {logs.open ? "Hide logs" : "Show logs"}
            </Button>
          </>
        }
      />
      <div
        className={cn(
          "grid items-start gap-4",
          aside && "@4xl:grid-cols-[minmax(0,5fr)_minmax(0,4fr)]",
        )}
      >
        <div className="grid min-w-0 gap-4">
          <StateCard
            app={app}
            machine={machine}
            result={result}
            version={
              showsServices
                ? undefined
                : readImage(app.services[0]?.image ?? "").version
            }
          />
          {recent && services}
        </div>
        {aside}
      </div>
      <LogPanel
        app={app}
        open={logs.open}
        onClose={() => {
          logs.close();
          logsButton.current?.focus();
        }}
      />
    </div>
  );
}

/** Whether the logs are open is part of the address, so that Back closes them on a phone. */
function useLogsInAddress(appId: string) {
  const [search] = useSearchParams();
  const [, navigate] = useLocation();
  const open = search.has("logs");
  function close() {
    // Going back leaves no extra step in the history, but only where opening them made one.
    if (history.state?.openedLogs) history.back();
    else navigate(appPath(appId), { replace: true });
  }
  function toggle() {
    if (open) close();
    else navigate("?logs", { state: { openedLogs: true } });
  }
  return { open, close, toggle };
}

function OutsideLink({
  href,
  look,
  children,
}: {
  href: string;
  look: "default" | "outline";
  children: ReactNode;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className={cn(buttonVariants({ variant: look }), "max-w-56 min-w-0")}
    >
      <span className="truncate">{children}</span>
      <ArrowUpRightIcon aria-hidden />
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}

function StateCard({
  app,
  machine,
  version,
  result,
}: {
  app: App;
  machine?: Machine;
  version?: string;
  /** How a change ended that this page saw running. */
  result?: Operation;
}) {
  const { change, operation, busy } = useAppChange(app);
  const actions = useSteadyActions(app, busy);
  const offline = machine?.online === false;

  return (
    <SectionCard title="State">
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
          <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
            <StateBadge state={app.state} />
            {app.updateAvailable && (
              <span className="inline-flex items-center gap-1.5">
                <CircleArrowUpIcon
                  aria-hidden
                  className="size-4 text-primary"
                />
                Update ready
              </span>
            )}
          </div>
          {actions.length > 0 && (
            <div className="flex flex-wrap gap-2 *:grow *:basis-32 @lg:*:grow-0 @lg:*:basis-auto">
              {actions.map((action) => {
                const { verb, icon: Icon } = actionWords[action];
                return (
                  <Button
                    key={action}
                    variant="outline"
                    disabled={busy}
                    focusableWhenDisabled
                    onClick={() => change(action)}
                  >
                    <Icon />
                    {verb} app
                  </Button>
                );
              })}
            </div>
          )}
        </div>
        {offline ? (
          <ProblemNote>
            {machine.name} is offline, so nothing can be done here.
          </ProblemNote>
        ) : (
          actions.length === 0 &&
          !busy &&
          app.state !== "starting" && (
            <p className="text-muted-foreground">
              This app can't be changed from here.
            </p>
          )
        )}
        {app.state === "unhealthy" && !operation && !result?.problem && (
          <ProblemNote>
            It runs, but its own health check fails. The logs may say why.
          </ProblemNote>
        )}
        {(operation ?? result) && (
          <div className="border-t pt-4">
            <OperationProgress operation={(operation ?? result)!} />
          </div>
        )}
        <dl className="flex flex-wrap gap-x-10 gap-y-3 border-t pt-3">
          <Fact name="Machine">
            {machine ? (
              <Link
                href={machinePath(machine.id)}
                className="underline-offset-4 hover:underline"
              >
                {machine.name}
              </Link>
            ) : (
              app.machineId
            )}
          </Fact>
          {version && <Fact name="Version">{version}</Fact>}
          {app.dataBytes !== undefined && (
            <Fact name="Space used">{formatBytes(app.dataBytes)}</Fact>
          )}
        </dl>
      </div>
    </SectionCard>
  );
}

function Fact({ name, children }: { name: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-muted-foreground">{name}</dt>
      <dd className="font-medium [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

/**
 * The buttons stay where they are while an app changes, although it offers nothing in the middle of
 * that. Otherwise the page would jump and the keyboard would lose its place.
 */
function useSteadyActions(app: App, busy: boolean): AppAction[] {
  const [last, setLast] = useState(app.actions);
  const isBetween =
    busy || (app.state === "starting" && app.actions.length === 0);
  if (!isBetween && app.actions !== last) setLast(app.actions);
  return isBetween ? last : app.actions;
}

/** How a change ended that this page saw running. */
function useResult(appId: string): Operation | undefined {
  const running = useRunningOperation(appId);
  const [watched, setWatched] = useState<string>();
  if (running && running.id !== watched) setWatched(running.id);
  return useDen("operations")?.find(
    ({ id, target, status }) =>
      id === watched && target.id === appId && status !== "running",
  );
}

function ServicesCard({ rows }: { rows: ReturnType<typeof serviceRows> }) {
  return (
    <SectionCard title="Services" padded={false}>
      <List>
        {rows.map(({ part, service }) => {
          const { name, version } = readImage(service?.image ?? "");
          const label = part?.label ?? service!.name;
          const image =
            part || name === label
              ? version
              : [name, version].filter(Boolean).join(" ");
          return (
            <ListRow
              key={part ? part.url : service!.name}
              href={part?.url}
              icon={part && <AppIcon name={label} src={part.tile.icon} />}
              title={label}
              detail={
                <span className="flex flex-wrap gap-x-3">
                  {part?.tile.description && (
                    <span>{part.tile.description}</span>
                  )}
                  {image && <span>{image}</span>}
                </span>
              }
              trailing={service && <StateBadge state={service.state} />}
            />
          );
        })}
      </List>
    </SectionCard>
  );
}

function RecentCard({
  operations,
  shownAbove,
}: {
  operations: Operation[];
  /** The change whose problem is on the page already. */
  shownAbove?: string;
}) {
  return (
    <SectionCard title="Recent changes" padded={false}>
      <ul className="divide-y divide-border/70">
        {operations.map((operation) => {
          const { id, status, startedAt, problem } = operation;
          const { done, verb, doing } = wordsFor(operation);
          const succeeded = status === "succeeded";
          const Icon = succeeded ? CircleCheckIcon : CircleXIcon;
          return (
            <li key={id} className="flex gap-2.5 px-4 py-2.5">
              <Icon
                aria-hidden
                className={
                  succeeded
                    ? "mt-0.5 size-4 shrink-0 text-muted-foreground"
                    : "mt-0.5 size-4 shrink-0 text-destructive"
                }
              />
              <div className="min-w-0 grow">
                <div className="flex flex-wrap justify-between gap-x-3">
                  <span className="font-medium">
                    {succeeded
                      ? done
                      : status === "failed"
                        ? `Couldn't ${verb.toLowerCase()}`
                        : `${doing} didn't finish`}
                  </span>
                  <span className="text-muted-foreground">
                    <RelativeTime at={startedAt} />
                    {succeeded && `, took ${took(operation)}`}
                  </span>
                </div>
                {problem && id !== shownAbove && (
                  <p className="text-muted-foreground [overflow-wrap:anywhere]">
                    {problem}
                  </p>
                )}
              </div>
            </li>
          );
        })}
      </ul>
    </SectionCard>
  );
}
