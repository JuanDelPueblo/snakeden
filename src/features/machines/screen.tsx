import { HardDriveIcon, ServerCogIcon } from "lucide-react";
import { type ReactNode, useEffect } from "react";
import { Redirect, useParams } from "wouter";
import { PoolCard } from "@/features/storage/pool-card.tsx";
import { AddShare, FolderDetails } from "@/features/storage/folders.tsx";
import { groupStorage, hasFolders } from "@/features/storage/grouping.ts";
import { List, ListRow } from "@/web/components/list.tsx";
import { EmptyState, LevelIcon, ProblemNote } from "@/web/components/notes.tsx";
import { LastSeen } from "@/web/components/outdated-note.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { ProblemList } from "@/web/components/problem-list.tsx";
import { RecentChanges } from "@/web/components/recent-changes.tsx";
import { Card, SectionCard } from "@/web/components/section-card.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { Tab, Tabs } from "@/web/components/tabs.tsx";
import { TextLink } from "@/web/components/text-link.tsx";
import { UsageBar } from "@/web/components/usage-bar.tsx";
import { mountLabel } from "@/features/storage/words.ts";
import { useIsHome } from "@/web/dens.ts";
import { useDen, useRunningOperation } from "@/web/live.ts";
import { leaveTo, usePlace, useReturnToLink } from "@/web/navigation.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";
import {
  fileSystemAnchor,
  machinePath,
  machineSetupPath,
} from "@/web/paths.ts";
import { type FoundProblem, useOutdated, useProblems } from "@/web/problems.ts";
import { ChangedFilesCard } from "./changed-files-card.tsx";
import { thrownOut } from "./changes.ts";
import { DiskList } from "./disks-card.tsx";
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
  const apps = useDen("apps");
  const vms = useDen("vms");
  const pools = useDen("pools");
  const shares = useDen("shares");
  const snapshots = useDen("snapshots");
  const alerts = useDen("alerts");
  const allProblems = useProblems();
  const outdated = useOutdated(id);
  const storageReady = !!(pools && shares && snapshots);
  const ready =
    machines?.some((one) => one.id === id) === true &&
    (view !== "storage" || storageReady);
  useReturnToLink(ready, view ?? "overview");
  const place = usePlace(ready, {
    focusOnEntry:
      view === "storage" ||
      (view === "system" && location.hash === "#home-den"),
  });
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
  const groups =
    machine && view === "storage" && storageReady
      ? groupStorage(machine, pools, shares, snapshots, outdated ? [] : alerts)
      : undefined;
  const news = alerts?.filter((one) => one.level === "info" && isHere(one));
  const isOffline = machine?.online === false;
  const system = machine?.system;
  // Whoever restarts it knows that it's away for a moment.
  const isRestarting = running?.action === "restart";
  const seen = outdated && !isRestarting && <LastSeen outdated={outdated} />;
  const hasStorage =
    system !== undefined ||
    pools?.some(isHere) ||
    shares?.some(isHere) ||
    snapshots?.some(isHere) ||
    machine?.capabilities.includes("storage");
  // A page of the home den can neither remove a machine nor set it up again.
  const hasSystem = !!(system || machine?.ups || machine?.dns || !isHome);
  if (
    machine &&
    storageReady &&
    ((view === "storage" && !hasStorage) || (view === "system" && !hasSystem))
  ) {
    return <Redirect to={machinePath(id)} replace />;
  }

  return (
    <>
      <PageHeader
        title={machine?.name ?? "Machine"}
        actions={
          machine &&
          groups &&
          !outdated &&
          machine.canChange &&
          (groups.pools.length > 0 || shares?.some(isHere)) && (
            <AddShare machine={machine} />
          )
        }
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
        <div className="flex flex-col gap-6">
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
      {machine && view === "storage" && !groups && <CardSkeleton />}
      {machine && groups && (
        <div className="flex flex-col gap-6">
          {!system && !groups.pools.length && !hasFolders(groups.unmatched) && (
            <p className="text-muted-foreground">No storage reported yet.</p>
          )}
          {groups.systems.length > 0 && (
            <SectionCard title="File systems" description={seen}>
              <div className="divide-y divide-border/70">
                {groups.systems.map((group) => {
                  const { name, usage, level, parts } = group.system;
                  const parent = fileSystemAnchor(name);
                  const description = [
                    mountLabel(
                      group.fsType,
                      group.path === "/" ? "/" : undefined,
                    ),
                    group.device && `/dev/${group.device}`,
                    !parts && "Read-only",
                  ]
                    .filter(Boolean)
                    .join(" · ");
                  return (
                    <section
                      id={parent}
                      key={parent}
                      aria-label={name}
                      className="flex flex-col gap-4 py-5 first:pt-0 last:pb-0"
                    >
                      <div className="grid items-start gap-x-10 gap-y-2 @3xl:grid-cols-2">
                        <div className="min-w-0">
                          <div className="mb-2 flex flex-wrap items-baseline gap-x-3 [overflow-wrap:anywhere]">
                            <h3 className="text-lg font-semibold tracking-tight">
                              {name}
                            </h3>
                            {description && (
                              <span className="text-sm text-muted-foreground">
                                {description}
                              </span>
                            )}
                          </div>
                          <UsageBar
                            label="Space in use"
                            usage={usage}
                            level={level}
                            parts={parts}
                            withAmounts
                          />
                        </div>
                        <div className="min-w-0 @3xl:self-center">
                          {group.disks.length > 0 ? (
                            <DiskList
                              machine={machine}
                              disks={group.disks}
                              place={place}
                            />
                          ) : (
                            <p className="text-sm text-muted-foreground">
                              Backing disk unknown
                            </p>
                          )}
                        </div>
                      </div>
                      <FolderDetails
                        machine={machine}
                        folders={group}
                        parent={parent}
                        name={name}
                        place={place}
                        nested
                      />
                    </section>
                  );
                })}
              </div>
            </SectionCard>
          )}
          {groups.pools.length > 0 && (
            <SectionCard title="Pools" description={seen}>
              <div className="divide-y divide-border/70">
                {groups.pools.map((group) => (
                  <div
                    key={group.pool.id}
                    className="py-5 first:pt-0 last:pb-0"
                  >
                    <PoolCard
                      pool={group.pool}
                      machine={machine}
                      disks={
                        <DiskList
                          machine={machine}
                          disks={group.disks}
                          place={place}
                        />
                      }
                    >
                      <FolderDetails
                        machine={machine}
                        folders={group}
                        parent={group.pool.id}
                        name={group.pool.name}
                        place={place}
                        nested
                      />
                    </PoolCard>
                  </div>
                ))}
              </div>
            </SectionCard>
          )}
          {groups.unmatchedDisks.length > 0 && (
            <SectionCard
              title="Unmatched disks"
              description={seen}
              padded={false}
            >
              <DiskList
                machine={machine}
                disks={groups.unmatchedDisks}
                place={place}
              />
            </SectionCard>
          )}
          {system &&
            system.host !== "container" &&
            !system.disks.length &&
            !groups.pools.some(({ disks }) => disks.length) && (
              <EmptyState icon={<HardDriveIcon />} title="No disks found" />
            )}
          {hasFolders(groups.unmatched) && (
            <SectionCard
              title="Unmatched folders"
              description="The machine hasn't reported a matching pool or drive."
            >
              <FolderDetails
                machine={machine}
                folders={groups.unmatched}
                parent="unmatched"
                name="unmatched folders"
                place={place}
              />
            </SectionCard>
          )}
          {snapshots?.some(isHere) && (
            <p className="text-sm text-muted-foreground">
              Snapshots share the original disks. Back up important files
              separately.
            </p>
          )}
        </div>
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
  const look = "flex min-w-0 flex-col gap-6 empty:hidden";
  return (
    <div className="grid items-start gap-6 lg:grid-cols-2">
      <div className={look}>{first}</div>
      <div className={look}>{second}</div>
    </div>
  );
}

const isAboutStorage = ({ href }: FoundProblem) =>
  /^\/machines\/.+\/storage#/.test(href);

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
