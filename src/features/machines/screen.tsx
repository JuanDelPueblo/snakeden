import { BoxesIcon, HardDriveIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useParams } from "wouter";
import type { App, Machine, Pool, Vm } from "@/core/types.ts";
import { AppIcon } from "@/web/components/app-icon.tsx";
import { List, ListRow } from "@/web/components/list.tsx";
import { EmptyState, LevelIcon, ProblemNote } from "@/web/components/notes.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { ProblemList } from "@/web/components/problem-list.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ShowMore } from "@/web/components/show-more.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { StateBadge } from "@/web/components/state-badge.tsx";
import { UsageBar } from "@/web/components/usage-bar.tsx";
import { formatDate, formatMemory } from "@/web/format.ts";
import { useDen } from "@/web/live.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";
import { appPath, machinePath, poolPath, vmPath } from "@/web/paths.ts";
import { useOutdated, useProblems } from "@/web/problems.ts";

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
  const seen = outdated && (
    <>
      Last seen{" "}
      {outdated.seenAt ? <RelativeTime at={outdated.seenAt} /> : "a while ago"}
    </>
  );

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
              <Vms vms={vms?.filter(isHere) ?? []} seen={seen} />
            </div>
            <Apps apps={apps?.filter(isHere)} isOffline={isOffline} />
          </div>
        </div>
      )}
    </>
  );
}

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
      Online, started {formatDate(startedAt)} (<RelativeTime at={startedAt} />)
    </>
  ) : (
    "Online"
  );
}

function InUse({ machine }: { machine: Machine }) {
  const { online, cpuUse, memory, disk } = machine;
  if (cpuUse === undefined && !memory && !disk) return null;
  const isOld = online === false;
  return (
    <SectionCard
      title="In use"
      description={isOld && "Before the machine went offline"}
    >
      <div className="grid gap-4">
        {/* How busy it once was says nothing. */}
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
        {pools.map(({ id, name, usage, condition }) => (
          <ListRow
            key={id}
            href={poolPath(id)}
            icon={
              condition === "healthy" ? (
                <HardDriveIcon
                  aria-hidden
                  className="size-5 shrink-0 text-muted-foreground"
                />
              ) : (
                <>
                  <LevelIcon level="warning" className="size-5" />
                  <span className="sr-only">Needs attention</span>
                </>
              )
            }
            title={<UsageBar label={name} usage={usage} />}
          />
        ))}
      </List>
    </SectionCard>
  );
}

function Vms({ vms, seen }: { vms: Vm[]; seen: ReactNode }) {
  if (vms.length === 0) return null;
  return (
    <SectionCard title="VMs" description={seen} padded={false}>
      <ShowMore items={vms} limit={6} what="VMs">
        {(shown) => (
          <List>
            {shown.map(({ id, name, state, memoryBytes }) => (
              <ListRow
                key={id}
                href={vmPath(id)}
                title={name}
                detail={`${formatMemory(memoryBytes)} of memory`}
                trailing={
                  <StateBadge state={state} isOld={seen !== undefined} />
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
  if (!apps) return <CardSkeleton cards={1} />;
  const sorted = apps.toSorted((a, b) => a.name.localeCompare(b.name));
  return (
    <SectionCard
      title="Apps"
      description={
        isOffline &&
        apps.length > 0 &&
        "Can't be seen while the machine is offline"
      }
      padded={false}
    >
      {apps.length === 0 && (
        <EmptyState icon={<BoxesIcon />} title="No apps on this machine" />
      )}
      <ShowMore items={sorted} limit={10} what="apps">
        {(shown) => (
          <List>
            {shown.map(({ id, name, icon, description, state }) => (
              <ListRow
                key={id}
                href={appPath(id)}
                icon={<AppIcon name={name} src={icon} />}
                title={name}
                detail={description}
                trailing={
                  state !== "running" &&
                  !isOffline && <StateBadge state={state} />
                }
              />
            ))}
          </List>
        )}
      </ShowMore>
    </SectionCard>
  );
}
