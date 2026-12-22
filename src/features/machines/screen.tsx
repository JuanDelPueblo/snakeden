import { BoxesIcon, HardDriveIcon, MonitorIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useParams } from "wouter";
import type { App, Machine, Pool, Vm } from "@/core/types.ts";
import { describeApp } from "@/web/apps.ts";
import { AppIcon } from "@/web/components/app-icon.tsx";
import { List, ListRow } from "@/web/components/list.tsx";
import { EmptyState, LevelIcon, ProblemNote } from "@/web/components/notes.tsx";
import { NoneLoaded } from "@/web/components/outdated-note.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { ProblemList } from "@/web/components/problem-list.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ShowMore } from "@/web/components/show-more.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { StateBadge } from "@/web/components/state-badge.tsx";
import { UsageBar } from "@/web/components/usage-bar.tsx";
import { formatDate, formatVmSize } from "@/web/format.ts";
import { useDen } from "@/web/live.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";
import { appPath, machinePath, poolPath, vmPath } from "@/web/paths.ts";
import {
  type Outdated,
  poolLevel,
  useAppsOutdated,
  useOutdated,
  useProblems,
} from "@/web/problems.ts";

export default function MachineScreen() {
  const { machine: id } = useParams<{ machine: string }>();
  const machines = useDen("machines");
  const apps = useDen("apps");
  const vms = useDen("vms");
  const pools = useDen("pools");
  const alerts = useDen("alerts");
  const allProblems = useProblems();
  const outdated = useOutdated(id);

  const machine = machines?.find((one) => one.id === id);
  if (machines && !machine) return <NotFoundScreen title="Machine not found" />;

  const isHere = (one: { machineId?: string }) => one.machineId === id;
  const problems = allProblems.filter(isHere);
  const news = alerts?.filter((one) => one.level === "info" && isHere(one));
  const isOffline = machine?.online === false;
  // Storage and VMs come from a system of their own, which can fail while the machine runs.
  const seen = outdated && lastSeen(outdated);

  return (
    <>
      <PageHeader
        title={machine?.name ?? "Machine"}
        description={
          machine && (
            <Summary
              machine={machine}
              offlineSince={
                problems.find((one) => one.id === `offline ${id}`)?.since
              }
            />
          )
        }
        back={{ href: "/", label: "Home" }}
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
          <div className="grid items-start gap-4 lg:grid-cols-2">
            <div className="flex min-w-0 flex-col gap-4">
              <InUse machine={machine} />
              <Pools pools={pools?.filter(isHere) ?? []} seen={seen} />
              <Vms
                vms={vms?.filter(isHere) ?? []}
                seen={seen}
                outdated={outdated}
              />
            </div>
            <Apps apps={apps?.filter(isHere)} isOffline={isOffline} />
          </div>
        </div>
      )}
    </>
  );
}

const lastSeen = ({ seenAt }: Outdated) => (
  <>Last seen {seenAt ? <RelativeTime at={seenAt} /> : "a while ago"}</>
);

function Summary({
  machine: { online, startedAt },
  offlineSince,
}: {
  machine: Machine;
  offlineSince?: string;
}) {
  if (online === null) return "Not known yet";
  if (!online) {
    return offlineSince ? (
      <>
        Offline since {formatDate(offlineSince)} (
        <RelativeTime at={offlineSince} />)
      </>
    ) : (
      "Offline"
    );
  }
  return startedAt ? (
    <>
      Online, started <RelativeTime at={startedAt} />
    </>
  ) : (
    "Online"
  );
}

function InUse({ machine }: { machine: Machine }) {
  const { online, cpuUse, memory, disk } = machine;
  if (cpuUse === undefined && !memory && !disk) return null;
  const isOld = online === false;
  // How busy it once was says nothing.
  if (isOld && !disk) return null;
  return (
    <SectionCard
      title="In use"
      description={isOld && "Before the machine went offline"}
    >
      <div className="grid gap-4">
        {cpuUse !== undefined && !isOld && (
          <UsageBar label="Processor" value={cpuUse} />
        )}
        {memory && !isOld && <UsageBar label="Memory" memory={memory} />}
        {disk && <UsageBar label="Disk" usage={disk} />}
      </div>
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
              title={<UsageBar label={pool.name} usage={pool.usage} />}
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
      description={apps.length > 0 && outdated && lastSeen(outdated)}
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
