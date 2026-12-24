import { cn } from "cn";
import {
  ArrowUpRightIcon,
  CircleArrowUpIcon,
  ScrollTextIcon,
  SquareIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { Link, useLocation, useParams, useSearchParams } from "wouter";
import type { App, Machine } from "@/core/types.ts";
import { AutomationsCard } from "@/features/automations/app-card.tsx";
import { useAction } from "@/web/api.ts";
import { AppIcon } from "@/web/components/app-icon.tsx";
import { Fact } from "@/web/components/facts.tsx";
import { List, ListRow } from "@/web/components/list.tsx";
import { MistakesNote } from "@/web/components/mistakes-note.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import {
  AppsOutdatedNote,
  NoneLoaded,
} from "@/web/components/outdated-note.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { RecentChanges, useResult } from "@/web/components/recent-changes.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { StateBadge } from "@/web/components/state-badge.tsx";
import { StateCard, useSteadyActions } from "@/web/components/state-card.tsx";
import { TextLink } from "@/web/components/text-link.tsx";
import { Button, buttonVariants } from "@/web/components/ui/button.tsx";
import { formatBytes, formatCores, formatMemory } from "@/web/format.ts";
import { useDen, useLoad } from "@/web/live.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";
import { appPath, appSettingsPath, machinePath } from "@/web/paths.ts";
import { findSilent, useAppsOutdated } from "@/web/problems.ts";
import {
  actionsOf,
  actionWords,
  useAppChange,
  usesSettings,
} from "./actions.ts";
import { BackupsCard } from "./backups-card.tsx";
import { EarlierCard } from "./earlier-card.tsx";
import { readImage, serviceRows, updateLabel } from "./describe.ts";
import { FirstStep } from "./install/first-step.tsx";
import { LogPanel } from "./log-panel.tsx";
import { RemoveCard } from "./remove-card.tsx";
import { UnfinishedSettings, UpdatesCard } from "./updates.tsx";

const back = { href: "/apps", label: "Apps" };

export default function AppScreen() {
  const { machine, name } = useParams<{ machine: string; name: string }>();
  const id = `${machine}/${name}`;
  const app = useDen("apps")?.find((one) => one.id === id);
  const known = useDen("apps") !== undefined;
  const isSilent = findSilent(useDen("connections")).some(
    (one) => one.id === `agent:${machine}`,
  );
  const outdated = useAppsOutdated() !== undefined || isSilent;
  const [lastName, setLastName] = useState({ id, name: "" });
  if (app && (lastName.id !== id || lastName.name !== app.name)) {
    setLastName({ id, name: app.name });
  }

  if (app) return <AppPage key={id} app={app} />;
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
                    isOffline || app.state === "stopped" ? "outline" : "default"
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
        <FirstStep appId={app.id} />
        <div className="grid items-start gap-4 @4xl:grid-cols-[minmax(0,5fr)_minmax(0,4fr)]">
          <div className="grid min-w-0 gap-4">
            <AppState
              app={app}
              machine={machine}
              isOffline={isOffline}
              version={
                showsServices
                  ? undefined
                  : readImage(app.services[0]?.image ?? "").version
              }
            />
            <UnfinishedSettings app={app} />
            <UpdatesCard app={app} />
            {app.unsavedVersion && (
              <ProblemNote title="Couldn't save the version in Git">
                {app.unsavedVersion}
              </ProblemNote>
            )}
            {app.versionsProblem && (
              <ProblemNote title="Couldn't check for new versions">
                {app.versionsProblem}
              </ProblemNote>
            )}
            {showsServices && (
              <ServicesCard rows={rows} isOffline={isOffline} />
            )}
          </div>
          <div className="grid min-w-0 gap-4">
            <RecentChanges kind="app" id={app.id} />
            {/* Nothing can be changed on a machine that is off. */}
            {!isOffline && <EarlierCard app={app} />}
            <AutomationsCard app={app} />
            <BackupsCard app={app} />
            {!isOffline && (
              <RemoveCard app={app} machine={machine?.name ?? app.machineId} />
            )}
          </div>
        </div>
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
  machine,
  isOffline,
  version,
}: {
  app: App;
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
  const result = useResult(app.id);
  // An update or a start can wait an hour for its image.
  const building = useDen("automations")?.find(
    ({ appId, builds, running }) => appId === app.id && builds && running,
  );
  const stopBuild = useAction("/api/automations/stop");
  const isOld = useAppsOutdated() !== undefined;
  const needs = useLoad(app.machineId)?.apps.find(({ id }) => id === app.id);
  // The state next to it says what the title does. The lists of problems have no room for the reason.
  const trouble = useDen("alerts")?.find(
    ({ appId, text }) => appId === app.id && text,
  );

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
        (actions.length > 0 || building) && (
          <>
            {actions.map((action) => {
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
            })}
            {building && (
              <Button
                variant="outline"
                focusableWhenDisabled
                disabled={stopBuild.pending || isOffline || isOld}
                onClick={() => stopBuild.run({ id: building.id })}
              >
                {stopBuild.pending ? <Spinner /> : <SquareIcon />}
                Stop build
              </Button>
            )}
          </>
        )
      }
      note={
        isOffline ? (
          <ProblemNote>
            {machine?.name} is offline, so nothing can be done here.
          </ProblemNote>
        ) : (trouble || app.mistakesInGit) && !busy ? (
          <>
            {trouble && (
              <ProblemNote level={trouble.level}>{trouble.text}</ProblemNote>
            )}
            {app.mistakesInGit && (
              <MistakesNote
                title={
                  app.installed
                    ? "The changes in Git can't be installed"
                    : `${app.name} can't be installed yet`
                }
                mistakes={app.mistakesInGit}
              />
            )}
          </>
        ) : (
          offered.length === 0 &&
          !busy &&
          app.state !== "starting" &&
          (app.installProblem ? (
            <ProblemNote title={`${app.name} can't be installed yet`}>
              {app.installProblem}
            </ProblemNote>
          ) : app.state === "unknown" ? (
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
          {app.updatesItself && (
            <Fact name="New versions">Installed by themselves</Fact>
          )}
          {needs && !isOffline && (
            <>
              <Fact name="Memory">{formatMemory(needs.memoryBytes)}</Fact>
              {needs.cores !== undefined && (
                <Fact name="Processor">{formatCores(needs.cores)}</Fact>
              )}
            </>
          )}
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
