import {
  ArchiveIcon,
  ChevronRightIcon,
  FolderIcon,
  HardDriveIcon,
  HistoryIcon,
  LayersIcon,
  type LucideIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { Link, Redirect } from "wouter";
import type { Machine, Pool, Usage } from "@/core/types.ts";
import { List, ListRow } from "@/web/components/list.tsx";
import { EmptyState, LevelIcon } from "@/web/components/notes.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { NothingFrom, OutdatedNote } from "@/web/components/outdated-note.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { Card, SectionCard } from "@/web/components/section-card.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { TextLink } from "@/web/components/text-link.tsx";
import { usageLevel } from "@/web/components/usage-bar.tsx";
import {
  formatBytes,
  formatCapacity,
  formatPercent,
  share,
} from "@/web/format.ts";
import { useDen } from "@/web/live.ts";
import { usePlace, useReturnToLink } from "@/web/navigation.ts";
import {
  backupsPath,
  diskPath,
  fileSystemAnchor,
  machinePath,
  poolPath,
  shareAnchor,
  snapshotsAnchor,
  storagePath,
} from "@/web/paths.ts";
import { useOutdated, useProblems } from "@/web/problems.ts";
import {
  type Folders,
  type StorageGroups,
  groupStorage,
  hasFolders,
} from "./grouping.ts";
import { PoolCondition } from "./pool-card.tsx";
import { OnOff } from "./folders.tsx";
import { lastBackup, shareKind, shareName } from "./words.ts";

export default function StorageScreen() {
  const pools = useDen("pools");
  const shares = useDen("shares");
  const snapshots = useDen("snapshots");
  const machines = useDen("machines");
  const known = !!(pools && shares && snapshots && machines);
  const place = usePlace(known);
  useReturnToLink(known, "storage");

  // Older bookmarks and notifications used the overview as a pool's detail page.
  const linked = pools?.find(({ id }) => id === place.id);
  if (linked) return <Redirect href={poolPath(linked.id)} replace />;

  const groups = known
    ? machines.flatMap((machine) => {
        const groups = groupStorage(machine, pools, shares, snapshots);
        return machine.capabilities.includes("storage") ||
          machine.system?.disks.length ||
          groups.systems.length ||
          groups.pools.length ||
          hasFolders(groups.unmatched)
          ? [{ machine, groups }]
          : [];
      })
    : [];
  return (
    <>
      <PageHeader title="Storage" />
      <BackupsLink />
      {!known && <CardSkeleton />}
      {known && !groups.length && (
        <NothingFrom capability="storage">
          <EmptyState icon={<HardDriveIcon />} title="No storage" />
        </NothingFrom>
      )}
      <div className="flex flex-col gap-6">
        {groups.map((group) => (
          <MachineStorage key={group.machine.id} {...group} />
        ))}
      </div>
    </>
  );
}

function MachineStorage({
  machine,
  groups: { systems, pools, unmatched },
}: {
  machine: Machine;
  groups: StorageGroups;
}) {
  const { id, name, system } = machine;
  const outdated = useOutdated(id);
  // A file system and a physical drive need not correspond one to one.
  const disks =
    system?.disks.filter(
      (disk) =>
        (!systems.length || disk.condition === "failing") &&
        !pools.some(({ pool }) =>
          pool.disks.some((member) => member.name === disk.name),
        ),
    ) ?? [];
  const empty =
    !systems.length && !pools.length && !hasFolders(unmatched) && !disks.length;
  return (
    <SectionCard
      title={<TextLink href={machinePath(id, "storage")}>{name}</TextLink>}
      padded={false}
    >
      {outdated && (
        <div className="py-2">
          <OutdatedNote machine={name} outdated={outdated} />
        </div>
      )}
      {empty && !outdated && (
        <p className="pt-3 text-muted-foreground">No storage reported yet.</p>
      )}
      <div className="divide-y divide-border/70">
        {disks.length > 0 && (
          <List>
            {disks.map((disk) => (
              <Row
                key={disk.id}
                icon={HardDriveIcon}
                href={diskPath(id, disk.id)}
                name={disk.name}
                amount={disk.sizeBytes > 0 && formatBytes(disk.sizeBytes)}
                state={
                  disk.condition === "failing" ? (
                    <Warning critical>Failing</Warning>
                  ) : disk.condition === "healthy" ? (
                    "Healthy"
                  ) : (
                    "Unknown"
                  )
                }
              />
            ))}
          </List>
        )}
        {systems.map((group) => {
          const { system: one } = group;
          const parent = fileSystemAnchor(one.name);
          return (
            <div
              role="group"
              key={parent}
              aria-label={`${one.name} on ${name}`}
            >
              <List>
                <Row
                  icon={HardDriveIcon}
                  name={one.name}
                  href={storagePath(id, parent)}
                  amount={capacity(one.usage)}
                  state={
                    !one.parts ? (
                      "Read-only"
                    ) : one.level ? (
                      <Warning critical={one.level === "critical"}>
                        Almost full
                      </Warning>
                    ) : (
                      one.usage.totalBytes > 0 &&
                      formatPercent(share(one.usage))
                    )
                  }
                />
              </List>
              <FolderRows
                machine={id}
                parent={parent}
                name={one.name}
                folders={group}
              />
            </div>
          );
        })}
        {pools.map((group) => {
          const { pool } = group;
          const level = usageLevel({ usage: pool.usage });
          const label = `Pool · ${pool.name}`;
          return (
            <div role="group" key={pool.id} aria-label={`${label} on ${name}`}>
              <List>
                <Row
                  icon={LayersIcon}
                  name={label}
                  href={poolPath(pool.id)}
                  amount={capacity(pool.usage)}
                  state={
                    level && pool.condition === "healthy" ? (
                      <Warning critical={level === "critical"}>
                        Almost full
                      </Warning>
                    ) : (
                      <PoolCondition pool={pool} />
                    )
                  }
                />
              </List>
              <FolderRows
                machine={id}
                parent={pool.id}
                name={pool.name}
                folders={group}
                pool={pool}
              />
            </div>
          );
        })}
        {hasFolders(unmatched) && (
          <div role="group" aria-label={`Unmatched folders on ${name}`}>
            <h3 className="px-1 py-3 font-medium">Unmatched folders</h3>
            <FolderRows
              machine={id}
              name="unmatched folders"
              parent="unmatched"
              folders={unmatched}
            />
          </div>
        )}
      </div>
    </SectionCard>
  );
}

function FolderRows({
  machine,
  parent,
  name,
  folders,
  pool,
}: {
  machine: string;
  parent: string;
  name: string;
  folders: Folders;
  pool?: Pool;
}) {
  if (!hasFolders(folders)) return null;
  const { shares, snapshots } = folders;
  const failed = snapshots.filter((one) => one.problem).length;
  return (
    <div className="ml-3 mb-2 border-l border-border pl-3">
      <List>
        {shares.map((one) => {
          // A share can be a subfolder. An unmeasured share has no reported size.
          const bytes = pool?.contents.find(
            (item) => item.shareId === one.id,
          )?.bytes;
          return (
            <Row
              key={one.id}
              icon={FolderIcon}
              name={`${shareKind(one)} · ${shareName(one)}`}
              href={storagePath(machine, shareAnchor(one.id))}
              amount={bytes !== undefined && `${formatBytes(bytes)} used`}
              state={<OnOff isOn={!one.problem} />}
            />
          );
        })}
        {snapshots.length > 0 && (
          <Row
            icon={HistoryIcon}
            name={
              <>
                Snapshots<span className="sr-only"> on {name}</span>
              </>
            }
            href={storagePath(machine, snapshotsAnchor(parent))}
            amount={`${snapshots.length} ${snapshots.length === 1 ? "schedule" : "schedules"}`}
            state={failed > 0 && <Warning>{failed} failed</Warning>}
          />
        )}
      </List>
    </div>
  );
}

function capacity(usage: Usage) {
  if (usage.totalBytes <= 0) return undefined;
  const { used, total } = formatCapacity(usage);
  return `${used} of ${total}`;
}

function Warning({
  critical,
  children,
}: {
  critical?: boolean;
  children: ReactNode;
}) {
  return (
    <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
      <LevelIcon level={critical ? "critical" : "warning"} />
      {children}
    </span>
  );
}

function Row({
  icon: Icon,
  href,
  name,
  amount,
  state,
}: {
  icon: LucideIcon;
  href: string;
  name: ReactNode;
  amount: ReactNode;
  state: ReactNode;
}) {
  return (
    <li className="relative flex min-h-12 items-center gap-x-3 px-1 py-2 transition-colors hover:bg-muted/60 active:bg-muted">
      <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <div className="grid min-w-0 grow grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 @xl:grid-cols-[minmax(0,1fr)_12rem_11rem]">
        <Link
          href={href}
          className="min-w-0 font-medium outline-none after:absolute after:inset-0 [overflow-wrap:anywhere] focus-visible:after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
        >
          {name}
        </Link>
        {amount && (
          <span className="col-start-1 row-start-2 text-sm text-muted-foreground tabular-nums @xl:col-start-2 @xl:row-start-1 @xl:text-right">
            {amount}
          </span>
        )}
        {state && (
          <span className="col-start-2 row-span-2 row-start-1 flex items-center justify-end text-right text-sm text-muted-foreground tabular-nums @max-xs:max-w-24 @max-xs:[&>span]:shrink @xl:col-start-3 @xl:row-span-1">
            {state}
          </span>
        )}
      </div>
      <ChevronRightIcon
        aria-hidden
        className="size-4 shrink-0 text-muted-foreground"
      />
    </li>
  );
}

/** The way to the backups, with what is most important about them. */
function BackupsLink() {
  const backups = useDen("backups");
  const problems = useProblems().filter(({ href }) => href === backupsPath);
  if (!backups || backups.length === 0) return null;
  const [problem] = problems;
  const last = lastBackup(backups);
  const isStarted = backups.some(({ targets }) => targets.length > 0);
  return (
    <Card variant="panel" className="mb-5">
      <List>
        <ListRow
          href={backupsPath}
          icon={
            problem ? (
              <LevelIcon level={problem.level} className="size-5" />
            ) : (
              <ArchiveIcon
                aria-hidden
                className="size-5 shrink-0 text-muted-foreground"
              />
            )
          }
          title="Backups"
          detail={
            problem ? (
              problem.title
            ) : last ? (
              <>
                Last one <RelativeTime at={last} />
              </>
            ) : isStarted ? (
              "The first one isn't done yet"
            ) : (
              "Nothing is backed up yet"
            )
          }
        />
      </List>
    </Card>
  );
}
