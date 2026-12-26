import { HardDriveIcon, ServerCogIcon } from "lucide-react";
import { type ReactNode, useEffect } from "react";
import { Redirect, useParams } from "wouter";
import type { Pool } from "@/core/types.ts";
import { List, ListRow } from "@/web/components/list.tsx";
import { LevelIcon, ProblemNote } from "@/web/components/notes.tsx";
import { LastSeen } from "@/web/components/outdated-note.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { ProblemList } from "@/web/components/problem-list.tsx";
import { RecentChanges } from "@/web/components/recent-changes.tsx";
import { Card, SectionCard } from "@/web/components/section-card.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { Tab, Tabs } from "@/web/components/tabs.tsx";
import { TextLink } from "@/web/components/text-link.tsx";
import { UsageBar } from "@/web/components/usage-bar.tsx";
import { useIsHome } from "@/web/dens.ts";
import { useDen, useRunningOperation } from "@/web/live.ts";
import { leaveTo, usePlace, useReturnToLink } from "@/web/navigation.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";
import { machinePath, machineSetupPath, poolPath } from "@/web/paths.ts";
import {
  type FoundProblem,
  poolLevel,
  useOutdated,
  useProblems,
} from "@/web/problems.ts";
import { poolParts } from "@/web/usage-parts.ts";
import { ChangedFilesCard } from "./changed-files-card.tsx";
import { thrownOut } from "./changes.ts";
import { DisksCard } from "./disks-card.tsx";
import { DnsCard } from "./dns-card.tsx";
import { HomeDenCard } from "./home-den-card.tsx";
import { InUseCard } from "./in-use-card.tsx";
import { KeyNote } from "./key-note.tsx";
import { RemoveCard } from "./remove-card.tsx";
import { AppsHere, VmsHere } from "./run-here.tsx";
import { MachineSummary, offlineProblem } from "./summary.tsx";
import { SystemCard } from "./system-card.tsx";
import { UpsCard } from "./ups-card.tsx";

export default function MachineScreen() {
  const { machine: id, view } = useParams<{
    machine: string;
    view?: string;
  }>();
  const machines = useDen("machines");
  useReturnToLink(!!machines, view ?? "overview");
  const apps = useDen("apps");
  const vms = useDen("vms");
  const pools = useDen("pools");
  const alerts = useDen("alerts");
  const allProblems = useProblems();
  const outdated = useOutdated(id);
  const place = usePlace(machines?.some((one) => one.id === id) === true);
  const running = useRunningOperation(id);

  const removal = useDen("operations")?.find(
    ({ target, action }) =>
      target.kind === "machine" && target.id === id && action === "remove",
  );

  const isHome = useIsHome();
  const machine = machines?.find((one) => one.id === id);
  const isGone = machines !== undefined && !machine;
  const wasRemoved =
    isGone && (removal?.status === "succeeded" || thrownOut.has(id));
  useEffect(() => {
    if (!wasRemoved) return;
    leaveTo("/machines");
    // Leaving takes a moment, and until then the machine counts as removed and not as unknown.
    return () => void thrownOut.delete(id);
  }, [wasRemoved, id]);
  const isView = view === undefined || view === "storage" || view === "system";
  if (!isView || (isGone && !wasRemoved && removal?.status !== "running")) {
    return (
      <NotFoundScreen
        title="Machine not found"
        back={{ href: "/machines", label: "Go to Machines" }}
      />
    );
  }

  const isHere = (one: { machineId?: string }) => one.machineId === id;
  // The line below the name says already that the machine is offline.
  const problems = allProblems.filter(
    (one) => isHere(one) && one.id !== offlineProblem(id),
  );
  const ownPools = pools?.filter(isHere) ?? [];
  const news = alerts?.filter((one) => one.level === "info" && isHere(one));
  const isOffline = machine?.online === false;
  const system = machine?.system;
  // Whoever restarts it knows that it's away for a moment.
  const isRestarting = running?.action === "restart";
  const seen = outdated && !isRestarting && <LastSeen outdated={outdated} />;
  const hasStorage = system !== undefined || ownPools.length > 0;
  // A page of the home den can neither remove a machine nor set it up again.
  const hasSystem = !!(system || machine?.ups || machine?.dns || !isHome);
  if (
    machine &&
    pools &&
    ((view === "storage" && !hasStorage) || (view === "system" && !hasSystem))
  ) {
    return <Redirect to={machinePath(id)} replace />;
  }

  return (
    <>
      <PageHeader
        title={machine?.name ?? "Machine"}
        description={
          machine && <MachineSummary machine={machine} showConnectionLink />
        }
        back={{ href: "/machines", label: "Machines" }}
      />
      {!machine && <CardSkeleton />}
      {machine && (hasStorage || hasSystem) && (
        <Tabs label={machine.name} className="mb-4">
          <Tab href={machinePath(id)} current={view === undefined}>
            Overview
          </Tab>
          {hasStorage && (
            <Tab href={machinePath(id, "storage")} current={view === "storage"}>
              Storage
              <TabMark problems={problems.filter(isAboutStorage)} />
            </Tab>
          )}
          {hasSystem && (
            <Tab href={machinePath(id, "system")} current={view === "system"}>
              System
              <TabMark
                problems={problems.filter(({ href }) =>
                  href.startsWith(`${machinePath(id, "system")}#`),
                )}
                news={
                  system?.updates?.available
                    ? system.updates.available.isUrgent
                      ? "Security update"
                      : "Update"
                    : system?.restartNeededSince
                      ? "Restart needed"
                      : undefined
                }
              />
            </Tab>
          )}
        </Tabs>
      )}
      {machine && view === undefined && (
        <div className="flex flex-col gap-4">
          {problems.length > 0 && <ProblemList problems={problems} limit={3} />}
          {/* The card about the system says it, once there is one. */}
          {!system && outdated?.problem && (
            <ProblemNote>{outdated.problem}</ProblemNote>
          )}
          {news?.map((one) => (
            <ProblemNote key={one.id} level="info" title={one.title}>
              {one.text}
            </ProblemNote>
          ))}
          {!isOffline && !isHome && <KeyNote machine={machine} />}
          {!isOffline &&
            machine.failedChanges?.changes.map(({ title, problem }) => (
              <ProblemNote
                key={title}
                title={`"${title}" didn't work`}
                action={<TextLink href="/config">Look at the changes</TextLink>}
              >
                {problem}
              </ProblemNote>
            ))}
          <Columns>
            <>
              <InUseCard machine={machine} isRestarting={isRestarting} />
              <RecentChanges kind="machine" id={id} />
            </>
            <>
              <AppsHere
                apps={apps?.filter(isHere)}
                isOffline={isOffline}
                canInstall={
                  !isHome && !isOffline && machine.capabilities.includes("apps")
                }
              />
              <VmsHere
                vms={vms?.filter(isHere) ?? []}
                seen={seen}
                outdated={outdated}
              />
            </>
          </Columns>
        </div>
      )}
      {machine && view === "storage" && (
        <Columns>
          {system && (
            <DisksCard
              machine={machine}
              disks={system.disks}
              seen={seen}
              place={place}
            />
          )}
          <Pools pools={ownPools} seen={seen} />
        </Columns>
      )}
      {machine && view === "system" && (
        <Columns>
          <>
            {system && (
              <SystemCard machine={machine} system={system} seen={seen} />
            )}
            {machine.ups && <UpsCard ups={machine.ups} seen={seen} />}
            {machine.dns && (
              <DnsCard machine={machine} dns={machine.dns} seen={seen} />
            )}
          </>
          <>
            {machine.canSetUpAgain && !isHome && <SetUpAgain id={id} />}
            <ChangedFilesCard
              machine={machine}
              changed={system?.changedFiles}
              seen={seen}
            />
            <HomeDenCard machine={machine} />
            {!isHome && <RemoveCard machine={machine} />}
          </>
        </Columns>
      )}
    </>
  );
}

/** Two columns, or one below the other. Without anything in the first, the second takes its place. */
function Columns({
  children: [first, second],
}: {
  children: [ReactNode, ReactNode];
}) {
  const look = "flex min-w-0 flex-col gap-4 empty:hidden";
  return (
    <div className="grid items-start gap-4 lg:grid-cols-2">
      <div className={look}>{first}</div>
      <div className={look}>{second}</div>
    </div>
  );
}

/** A pool leads to its own page, but its disks and how full it is are here too. */
const isAboutStorage = ({ href }: FoundProblem) =>
  href.startsWith(poolPath("")) || /^\/machines\/.+\/storage#/.test(href);

/** Says on a tab that something in it needs a hand, or is new. */
function TabMark({
  problems,
  news,
}: {
  problems: FoundProblem[];
  news?: string;
}) {
  if (problems.length > 0) {
    const isCritical = problems.some(({ level }) => level === "critical");
    return (
      <>
        <LevelIcon level={isCritical ? "critical" : "warning"} />
        <span className="sr-only">Needs attention</span>
      </>
    );
  }
  if (!news) return null;
  return (
    <>
      <span aria-hidden className="size-2 rounded-full bg-primary" />
      <span className="sr-only">{news}</span>
    </>
  );
}

function SetUpAgain({ id }: { id: string }) {
  return (
    <Card>
      <List>
        <ListRow
          href={machineSetupPath(id)}
          icon={
            <ServerCogIcon
              aria-hidden
              className="size-5 shrink-0 text-muted-foreground"
            />
          }
          title="Set up again"
          detail="If SnakeDen's program on this machine is gone or broken"
        />
      </List>
    </Card>
  );
}

function Pools({ pools, seen }: { pools: Pool[]; seen: ReactNode }) {
  if (pools.length === 0) return null;
  return (
    <SectionCard title="Pools" description={seen} padded={false}>
      <List>
        {pools.map((pool) => {
          const level = poolLevel(pool);
          return (
            <ListRow
              key={pool.id}
              href={poolPath(pool.id)}
              icon={
                level ? (
                  <>
                    <LevelIcon level={level} className="size-5" />
                    <span className="sr-only">Needs attention</span>
                  </>
                ) : (
                  <HardDriveIcon
                    aria-hidden
                    className="size-5 shrink-0 text-muted-foreground"
                  />
                )
              }
              title={
                // A pool that could not be opened since the den started has no size.
                pool.usage.totalBytes > 0 ? (
                  <UsageBar
                    label={pool.name}
                    usage={pool.usage}
                    parts={poolParts(pool)}
                    withAmounts
                  />
                ) : (
                  pool.name
                )
              }
            />
          );
        })}
      </List>
    </SectionCard>
  );
}
