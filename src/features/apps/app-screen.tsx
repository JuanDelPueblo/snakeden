import { cn } from "cn";
import {
  ArrowUpRightIcon,
  CircleArrowUpIcon,
  ScrollTextIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { Link, useLocation, useParams, useSearchParams } from "wouter";
import type { App, Machine, Operation } from "@/core/types.ts";
import { AppIcon } from "@/web/components/app-icon.tsx";
import { Fact } from "@/web/components/facts.tsx";
import { List, ListRow } from "@/web/components/list.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import {
  AppsOutdatedNote,
  NoneLoaded,
} from "@/web/components/outdated-note.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { RecentChanges, useResult } from "@/web/components/recent-changes.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { StateBadge } from "@/web/components/state-badge.tsx";
import { StateCard, useSteadyActions } from "@/web/components/state-card.tsx";
import { TextLink } from "@/web/components/text-link.tsx";
import { Button, buttonVariants } from "@/web/components/ui/button.tsx";
import { formatBytes } from "@/web/format.ts";
import { useDen, useRunningOperation } from "@/web/live.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";
import { appPath, appSettingsPath, machinePath } from "@/web/paths.ts";
import { useAppsOutdated } from "@/web/problems.ts";
import {
  actionsOf,
  actionWords,
  useAppChange,
  usesSettings,
} from "./actions.ts";
import { readImage, serviceRows, updateLabel } from "./describe.ts";
import { FirstStep } from "./install/first-step.tsx";
import { InstallPage } from "./install/install-page.tsx";
import { LogPanel } from "./log-panel.tsx";
import { RemoveApp, RemovedScreen } from "./removal.tsx";
import { isUndoing, isUndoNext, UndoCard } from "./undo.tsx";
import { BlockedCard, UnfinishedSettings, UpdatesCard } from "./updates.tsx";
import { useKeptFocus } from "./use-kept-focus.ts";

const back = { href: "/apps", label: "Apps" };

export default function AppScreen() {
  const { machine, name } = useParams<{ machine: string; name: string }>();
  const id = `${machine}/${name}`;
  const app = useDen("apps")?.find((one) => one.id === id);
  const known = useDen("apps") !== undefined;
  const outdated = useAppsOutdated();
  const [last, setLast] = useState<{ id: string } & Partial<App>>({ id });
  const install = useDen("installs")?.find((one) => one.id === id);
  // Here, because an install can end just when the page of the app takes over.
  const result = useResult(id);
  const removal = useDen("operations")?.find(
    ({ action, target }) =>
      action === "remove" && target.kind === "app" && target.id === id,
  );
  useKeptFocus(id, install ? install.state : app ? "app" : "gone");
  const { name: nameNow, icon } = app ?? install ?? {};
  if (last.id !== id) setLast({ id });
  else if (nameNow && (last.name !== nameNow || last.icon !== icon)) {
    setLast({ id, name: nameNow, icon });
  }

  if (install) {
    return <InstallPage key={id} install={install} app={app} result={result} />;
  }
  if (app) return <AppPage key={id} app={app} result={result} />;
  if (!known) {
    return (
      <>
        <PageHeader title="App" back={back} />
        <CardSkeleton />
      </>
    );
  }
  if (outdated) {
    return (
      <>
        <PageHeader title="App" back={back} />
        <NoneLoaded what="this app">{null}</NoneLoaded>
      </>
    );
  }
  if (removal && ["running", "succeeded"].includes(removal.status)) {
    return <RemovedScreen operation={removal} icon={last.icon} />;
  }
  return (
    <NotFoundScreen
      title={last.name ? `${last.name} is gone` : "App not found"}
      back={{ href: "/apps", label: "Go to Apps" }}
    />
  );
}

/**
 * An app that is taken down has no services for a while. They stay on the page until the change is over, or
 * everything below them would jump twice.
 */
function useSteadyServices(app: App): App {
  const [last, setLast] = useState(app.services);
  const isChanging = useRunningOperation(app.id) !== undefined;
  if (app.services.length > 0 || !isChanging) {
    if (last !== app.services) setLast(app.services);
    return app;
  }
  const services = last.map((one) => ({ ...one, state: app.state }));
  return { ...app, services };
}

function AppPage({
  app: now,
  result,
}: {
  app: App;
  /** How a change ended that this page saw running. */
  result?: Operation;
}) {
  const app = useSteadyServices(now);
  const isOld = useAppsOutdated() !== undefined;
  const isChanging = useRunningOperation(app.id) !== undefined;
  const undo = app.undo && <UndoCard app={app} undo={app.undo} />;
  const machine = useDen("machines")?.find(({ id }) => id === app.machineId);
  const logs = useLogsInAddress(app.id);
  const logsButton = useRef<HTMLButtonElement>(null);
  const [main, ...others] = app.links.filter(({ tile }) => !tile);
  const rows = serviceRows(app);
  const isOffline = machine?.online === false;
  // A single service has nothing to add to what the first card says.
  const showsServices =
    rows.length > 1 ||
    rows.some(
      ({ part, service }) => part || (service && service.state !== app.state),
    );

  return (
    <>
      <div className="@container">
        <PageHeader
          title={app.name}
          icon={<AppIcon name={app.name} src={app.icon} size="lg" />}
          description={app.description}
          back={back}
          actions={
            <>
              {main && (
                <OutsideLink
                  href={main.url}
                  // Nobody can open it then, so it isn't what to do next.
                  look={
                    isOffline || app.state === "stopped" || isUndoNext(app)
                      ? "outline"
                      : "default"
                  }
                >
                  Open app
                </OutsideLink>
              )}
              {others.map(({ url, label }) => (
                <OutsideLink key={url} href={url} look="outline">
                  {label}
                </OutsideLink>
              ))}
              {/* Nothing can be started on a machine that is off. */}
              {app.settingsInGit && !isOffline && (
                <Link
                  href={appSettingsPath(app.id)}
                  className={cn(buttonVariants({ variant: "outline" }))}
                >
                  <SlidersHorizontalIcon />
                  Change settings
                </Link>
              )}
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
        <AppsOutdatedNote className="mb-4" />
        <FirstStep app={app} />
        <div className="grid items-start gap-4 @4xl:grid-cols-[minmax(0,5fr)_minmax(0,4fr)]">
          <div className="grid min-w-0 gap-4">
            <AppState
              app={app}
              result={result}
              machine={machine}
              isOffline={isOffline}
              version={
                showsServices
                  ? undefined
                  : readImage(app.services[0]?.image ?? "").version
              }
            />
            {isUndoNext(app) && !isOffline && undo}
            <UnfinishedSettings app={app} />
            <UpdatesCard app={app} />
            <BlockedCard app={app} />
            {showsServices && (
              <ServicesCard rows={rows} isOffline={isOffline} />
            )}
            {!isUndoNext(app) && !isOffline && undo}
          </div>
          <RecentChanges kind="app" id={app.id} />
        </div>
        {app.removable && !isOffline && (
          <RemoveApp app={app} disabled={isOld || isChanging} />
        )}
      </div>
      <LogPanel
        app={app}
        open={logs.open}
        onClose={() => {
          logs.close();
          logsButton.current?.focus();
        }}
      />
    </>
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
      className={cn(buttonVariants({ variant: look }), "min-w-0 sm:max-w-56")}
    >
      <span className="truncate">{children}</span>
      <ArrowUpRightIcon aria-hidden />
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}

function AppState({
  app,
  result,
  machine,
  isOffline,
  version,
}: {
  app: App;
  /** How a change ended that this page saw running. */
  result?: Operation;
  machine?: Machine;
  isOffline: boolean;
  version?: string;
}) {
  const { change, operation, busy, disabled } = useAppChange(app);
  const offered = actionsOf(app);
  const actions = useSteadyActions(
    // The note below this card has a button for new settings, which would do the same.
    offered.filter((one) => one !== "update" || !usesSettings(app)),
    busy || app.state === "starting",
  );
  const isOld = useAppsOutdated() !== undefined;

  return (
    <StateCard
      state={
        <>
          <StateBadge state={app.state} isOffline={isOffline} isOld={isOld} />
          {(app.updateAvailable || app.updates) && (
            <span className="inline-flex items-center gap-1.5">
              <CircleArrowUpIcon
                aria-hidden
                className={cn(
                  "size-4",
                  app.updateAvailable
                    ? "text-primary"
                    : "text-muted-foreground",
                )}
              />
              {updateLabel(app)}
            </span>
          )}
        </>
      }
      actions={
        actions.length > 0 &&
        // The app is down on purpose then, and "Start app" would look like the next step.
        !(
          operation &&
          (isUndoing(operation) || operation.action === "remove")
        ) &&
        actions.map((action) => {
          const { verb, icon: Icon } = actionWords[action];
          const isNext = action === "start" && app.state === "stopped";
          return (
            <Button
              key={action}
              variant={isNext ? "default" : "outline"}
              disabled={disabled}
              focusableWhenDisabled
              onClick={() => change(action)}
            >
              <Icon />
              {verb} app
            </Button>
          );
        })
      }
      note={
        isOffline ? (
          <ProblemNote>
            {machine?.name} is offline, so nothing can be done here.
          </ProblemNote>
        ) : (
          offered.length === 0 &&
          !busy &&
          !app.undo?.unfinished &&
          app.state !== "starting" &&
          (app.state === "unknown" ? (
            <ProblemNote>
              The state of {app.name} couldn't be loaded, so nothing can be done
              here.
            </ProblemNote>
          ) : (
            <p className="text-muted-foreground">
              This app can't be changed from here.
            </p>
          ))
        )
      }
      operation={operation ?? result}
      facts={
        <>
          <Fact name="Machine">
            {machine ? (
              <TextLink href={machinePath(machine.id)}>{machine.name}</TextLink>
            ) : (
              app.machineId
            )}
          </Fact>
          {version && <Fact name="Version">{version}</Fact>}
          {app.dataBytes !== undefined && (
            <Fact name="Space in use">{formatBytes(app.dataBytes)}</Fact>
          )}
        </>
      }
    />
  );
}

function ServicesCard({
  rows,
  isOffline,
}: {
  rows: ReturnType<typeof serviceRows>;
  isOffline: boolean;
}) {
  const isOld = useAppsOutdated() !== undefined;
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
              trailing={
                service && (
                  <StateBadge
                    state={service.state}
                    isOffline={isOffline}
                    isOld={isOld}
                  />
                )
              }
            />
          );
        })}
      </List>
    </SectionCard>
  );
}
