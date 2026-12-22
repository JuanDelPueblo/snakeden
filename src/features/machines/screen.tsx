import {
  BoxesIcon,
  HardDriveIcon,
  MonitorIcon,
  ServerCogIcon,
} from "lucide-react";
import { type ReactNode, useEffect } from "react";
import { useParams } from "wouter";
import type { App, Machine, Pool, Vm } from "@/core/types.ts";
import { describeApp } from "@/web/apps.ts";
import { AppIcon } from "@/web/components/app-icon.tsx";
import { List, ListRow } from "@/web/components/list.tsx";
import { MachineUsage } from "@/web/components/machine-usage.tsx";
import { EmptyState, LevelIcon, ProblemNote } from "@/web/components/notes.tsx";
import { LastSeen, NoneLoaded } from "@/web/components/outdated-note.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { ProblemList } from "@/web/components/problem-list.tsx";
import { RecentChanges } from "@/web/components/recent-changes.tsx";
import { Card, SectionCard } from "@/web/components/section-card.tsx";
import { ShowMore } from "@/web/components/show-more.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { StateBadge } from "@/web/components/state-badge.tsx";
import { UsageBar } from "@/web/components/usage-bar.tsx";
import { formatVmSize } from "@/web/format.ts";
import { useDen, useRunningOperation } from "@/web/live.ts";
import { leaveTo } from "@/web/navigation.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";
import {
  appPath,
  machinePath,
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
import { DisksCard } from "./disks-card.tsx";
import { RemoveCard } from "./remove-card.tsx";
import { MachineSummary, offlineProblem } from "./summary.tsx";
import { SystemCard } from "./system-card.tsx";
import { UpdatesCard } from "./updates-card.tsx";

export default function MachineScreen() {
  const { machine: id } = useParams<{ machine: string }>();
  const machines = useDen("machines");
  const apps = useDen("apps");
  const vms = useDen("vms");
  const pools = useDen("pools");
  const alerts = useDen("alerts");
  const allProblems = useProblems();
  const outdated = useOutdated(id);
  const running = useRunningOperation(id);

  const removal = useDen("operations")?.find(
    ({ target, action }) =>
      target.kind === "machine" && target.id === id && action === "remove",
  );

  const machine = machines?.find((one) => one.id === id);
  const isGone = machines !== undefined && !machine;
  const wasRemoved =
    isGone && (removal?.status === "succeeded" || thrownOut.has(id));
  useEffect(() => {
    if (!wasRemoved) return;
    thrownOut.delete(id);
    leaveTo("/machines");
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
  // Storage and VMs come from a system of their own, which can fail while the machine runs.
  // Whoever restarts it knows that it's away for a moment.
  const isRestarting = running?.action === "restart";
  const seen = outdated && !isRestarting && <LastSeen outdated={outdated} />;

  const inUse = machine && (
    <InUse
      machine={machine}
      hasPools={ownPools.length > 0}
      isRestarting={isRestarting}
    />
  );

  return (
    <>
      <PageHeader
        title={machine?.name ?? "Machine"}
        description={
          machine && <MachineSummary machine={machine} problems={allProblems} />
        }
        back={{ href: "/machines", label: "Machines" }}
      />
      {!machine && <CardSkeleton />}
      {machine && (
        <div className="flex flex-col gap-4">
          {problems.length > 0 && (
            <ProblemList problems={problems} here={machinePath(id)} />
          )}
          {news?.map((one) => (
            <ProblemNote key={one.id} level="info" title={one.title}>
              {one.text}
            </ProblemNote>
          ))}
          {system && machine.canGetHelper && (
            <SetUpRow
              id={id}
              title="Set up again"
              detail="If SnakeDen's program on this machine is gone or broken"
            />
          )}
          <div className="grid items-start gap-4 lg:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-4">
              {system && (
                <>
                  <SystemCard machine={machine} system={system} seen={seen} />
                  <UpdatesCard machine={machine} system={system} seen={seen} />
                </>
              )}
              {!system && inUse}
              {system && (
                <DisksCard machine={machine} disks={system.disks} seen={seen} />
              )}
              <Pools pools={ownPools} seen={seen} />
              <Vms
                vms={vms?.filter(isHere) ?? []}
                seen={seen}
                outdated={outdated}
              />
            </div>
            <div className="flex min-w-0 flex-col gap-4">
              {system && inUse}
              <Apps apps={apps?.filter(isHere)} isOffline={isOffline} />
              {(system || machine.joined) && (
                <RecentChanges kind="machine" id={id} />
              )}
            </div>
          </div>
          {machine.canGetApps && !machine.canGetHelper && !isOffline && (
            <SetUpRow
              id={id}
              title="Set up apps"
              detail="Takes one command on the machine"
            />
          )}
          {/* Nobody can type a command on a machine that is off. */}
          {!system && machine.canGetHelper && !isOffline && (
            <SetUpRow
              id={id}
              title="Show disks and system updates"
              detail="Takes one command on the machine"
            />
          )}
          {machine.joined && <RemoveCard machine={machine} />}
        </div>
      )}
    </>
  );
}

function SetUpRow({
  id,
  title,
  detail,
}: {
  id: string;
  title: string;
  detail: string;
}) {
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
          title={title}
          detail={detail}
        />
      </List>
    </Card>
  );
}

function InUse({
  machine,
  hasPools,
  isRestarting,
}: {
  machine: Machine;
  hasPools: boolean;
  isRestarting: boolean;
}) {
  const { online, cpuUse, memory, disks = [], system } = machine;
  const hasStorage = system
    ? system.fileSystems.length > 0
    : !hasPools && disks.length > 0;
  const isOld = online === false;
  const isKnown = !isOld && (cpuUse !== undefined || memory !== undefined);
  if (!isKnown && !hasStorage) return null;
  return (
    <SectionCard
      title="In use"
      description={isOld && !isRestarting && "Before the machine went offline"}
    >
      <MachineUsage machine={machine} withPools={false} />
    </SectionCard>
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
                  <UsageBar label={pool.name} usage={pool.usage} />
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
                  <StateBadge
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
}: {
  apps: App[] | undefined;
  isOffline: boolean;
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
            <EmptyState icon={<BoxesIcon />} title="No apps on this machine" />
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
                  <StateBadge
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
