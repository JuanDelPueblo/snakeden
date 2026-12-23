import {
  BoxesIcon,
  HardDriveIcon,
  MonitorIcon,
  PlusIcon,
  ServerCogIcon,
} from "lucide-react";
import { type ComponentProps, type ReactNode, useEffect } from "react";
import { Link, useParams } from "wouter";
import { doing } from "@/core/change-words.ts";
import type { App, Pool, Vm } from "@/core/types.ts";
import { describeApp } from "@/web/apps.ts";
import { AppIcon } from "@/web/components/app-icon.tsx";
import { List, ListRow } from "@/web/components/list.tsx";
import { EmptyState, LevelIcon, ProblemNote } from "@/web/components/notes.tsx";
import { LastSeen, NoneLoaded } from "@/web/components/outdated-note.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { ProblemList } from "@/web/components/problem-list.tsx";
import { RecentChanges } from "@/web/components/recent-changes.tsx";
import { Card, SectionCard } from "@/web/components/section-card.tsx";
import { ShowMore } from "@/web/components/show-more.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { TextLink } from "@/web/components/text-link.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { StateBadge } from "@/web/components/state-badge.tsx";
import { buttonVariants } from "@/web/components/ui/button.tsx";
import { UsageBar } from "@/web/components/usage-bar.tsx";
import { useIsHome } from "@/web/dens.ts";
import { poolParts } from "@/web/usage-parts.ts";
import { InUseCard } from "./in-use-card.tsx";
import { formatVmSize } from "@/web/format.ts";
import { useDen, useRunningOperation } from "@/web/live.ts";
import { leaveTo, usePlace } from "@/web/navigation.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";
import {
  appPath,
  installPath,
  machineSetupPath,
  poolPath,
  vmPath,
} from "@/web/paths.ts";
import {
  type Outdated,
  poolLevel,
  useAppsOutdated,
  useOutdated,
  useProblems,
} from "@/web/problems.ts";
import { thrownOut } from "./changes.ts";
import { ChangedFilesCard } from "./changed-files-card.tsx";
import { DisksCard } from "./disks-card.tsx";
import { DnsCard } from "./dns-card.tsx";
import { HomeDenCard } from "./home-den-card.tsx";
import { KeyNote } from "./key-note.tsx";
import { RemoveCard } from "./remove-card.tsx";
import { MachineSummary, offlineProblem } from "./summary.tsx";
import { SystemCard } from "./system-card.tsx";
import { UpdatesCard } from "./updates-card.tsx";
import { UpsCard } from "./ups-card.tsx";

export default function MachineScreen() {
  const { machine: id } = useParams<{ machine: string }>();
  const machines = useDen("machines");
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
  if (isGone && !wasRemoved && removal?.status !== "running") {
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

  return (
    <>
      <PageHeader
        title={machine?.name ?? "Machine"}
        description={machine && <MachineSummary machine={machine} />}
        back={{ href: "/machines", label: "Machines" }}
      />
      {!machine && <CardSkeleton />}
      {machine && (
        <div className="flex flex-col gap-4">
          {problems.length > 0 && <ProblemList problems={problems} />}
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
          {machine.canSetUpAgain && !isHome && (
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
          )}
          <div className="grid items-start gap-4 lg:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-4">
              {system && (
                <>
                  <SystemCard machine={machine} system={system} seen={seen} />
                  <UpdatesCard machine={machine} system={system} seen={seen} />
                  <DisksCard
                    machine={machine}
                    disks={system.disks}
                    seen={seen}
                    place={place}
                  />
                </>
              )}
              <Pools pools={ownPools} seen={seen} />
              <Vms
                vms={vms?.filter(isHere) ?? []}
                seen={seen}
                outdated={outdated}
              />
            </div>
            <div className="flex min-w-0 flex-col gap-4">
              <InUseCard machine={machine} isRestarting={isRestarting} />
              {machine.dns && (
                <DnsCard machine={machine} dns={machine.dns} seen={seen} />
              )}
              {machine.ups && <UpsCard ups={machine.ups} seen={seen} />}
              <Apps
                apps={apps?.filter(isHere)}
                isOffline={isOffline}
                canInstall={
                  !isHome && !isOffline && machine.capabilities.includes("apps")
                }
              />
              <ChangedFilesCard
                machine={machine}
                changed={system?.changedFiles}
                seen={seen}
              />
              <RecentChanges kind="machine" id={id} />
            </div>
          </div>
          <HomeDenCard machine={machine} />
          {!isHome && <RemoveCard machine={machine} />}
        </div>
      )}
    </>
  );
}

function Pools({ pools, seen }: { pools: Pool[]; seen: ReactNode }) {
  if (pools.length === 0) return null;
  return (
    <SectionCard title="Storage" description={seen} padded={false}>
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

function Vms({
  vms,
  seen,
  outdated,
}: {
  vms: Vm[];
  seen: ReactNode;
  outdated?: Outdated;
}) {
  if (vms.length === 0) return null;
  return (
    <SectionCard title="VMs" description={seen} padded={false}>
      <ShowMore items={vms} limit={6} what="VMs">
        {(shown) => (
          <List>
            {shown.map((vm) => (
              <ListRow
                key={vm.id}
                href={vmPath(vm.id)}
                icon={
                  <MonitorIcon
                    aria-hidden
                    className="size-5 shrink-0 text-muted-foreground"
                  />
                }
                title={vm.name}
                detail={formatVmSize(vm)}
                trailing={
                  <CurrentState
                    id={vm.id}
                    state={vm.state}
                    isOffline={outdated?.reason === "offline"}
                    isOld={outdated !== undefined}
                  />
                }
              />
            ))}
          </List>
        )}
      </ShowMore>
    </SectionCard>
  );
}

function Apps({
  apps,
  isOffline,
  canInstall,
}: {
  apps: App[] | undefined;
  isOffline: boolean;
  canInstall: boolean;
}) {
  const outdated = useAppsOutdated();
  if (!apps) return <CardSkeleton cards={1} />;
  const sorted = apps.toSorted((a, b) => a.name.localeCompare(b.name));
  return (
    <SectionCard
      title="Apps"
      description={
        apps.length > 0 && outdated && <LastSeen outdated={outdated} />
      }
      padded={false}
    >
      {apps.length === 0 && (
        <div className="px-4 pb-4">
          <NoneLoaded what="apps">
            <EmptyState
              icon={<BoxesIcon />}
              title="No apps on this machine"
              action={
                canInstall && (
                  <Link href={installPath()} className={buttonVariants()}>
                    <PlusIcon />
                    Install app
                  </Link>
                )
              }
            />
          </NoneLoaded>
        </div>
      )}
      <ShowMore items={sorted} limit={10} what="apps">
        {(shown) => (
          <List>
            {shown.map((app) => (
              <ListRow
                key={app.id}
                href={appPath(app.id)}
                icon={<AppIcon name={app.name} src={app.icon} />}
                title={app.name}
                detail={describeApp(app)}
                trailing={
                  <CurrentState
                    id={app.id}
                    state={app.state}
                    isOffline={isOffline}
                    isOld={outdated !== undefined}
                  />
                }
              />
            ))}
          </List>
        )}
      </ShowMore>
    </SectionCard>
  );
}

/** The state of an app or a VM. While it's being changed it stops for a moment, and nobody wanted that. */
function CurrentState({
  id,
  ...state
}: { id: string } & ComponentProps<typeof StateBadge>) {
  const operation = useRunningOperation(id);
  if (!operation || state.isOffline) return <StateBadge {...state} />;
  return (
    <span className="inline-flex items-center gap-1.5 text-muted-foreground">
      <Spinner className="text-primary" />
      {doing(operation)}
    </span>
  );
}
