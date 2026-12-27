import { cn } from "cn";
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
import { findOutdated, type Outdated, useProblems } from "@/web/problems.ts";
import {
  type Folders,
  type StorageGroups,
  groupStorage,
  hasFolders,
} from "./grouping.ts";
import { PoolCondition } from "./pool-card.tsx";
import { OnOff } from "./folders.tsx";
import type { StorageDisk } from "./disks.ts";
import { mountLabel, lastBackup, shareKind, shareName } from "./words.ts";

export default function StorageScreen() {
  const pools = useDen("pools");
  const shares = useDen("shares");
  const snapshots = useDen("snapshots");
  const machines = useDen("machines");
  const alerts = useDen("alerts");
  const connections = useDen("connections");
  const known = !!(pools && shares && snapshots && machines);
  const place = usePlace(known);
  useReturnToLink(known, "storage");

  // Older bookmarks and notifications used the overview as a pool's detail page.
  const linked = pools?.find(({ id }) => id === place.id);
  if (linked) return <Redirect href={poolPath(linked.id)} replace />;

  const groups = known
    ? machines.flatMap((machine) => {
        const outdated = findOutdated(machine.id, { machines, connections });
        const groups = groupStorage(
          machine,
          pools,
          shares,
          snapshots,
          outdated ? [] : alerts,
        );
        return machine.capabilities.includes("storage") ||
          machine.system?.disks.length ||
          groups.systems.length ||
          groups.pools.length ||
          hasFolders(groups.unmatched)
          ? [{ machine, groups, outdated }]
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
  groups: { systems, pools, unmatched, unmatchedDisks },
  outdated,
}: {
  machine: Machine;
  groups: StorageGroups;
  outdated?: Outdated;
}) {
  const { id, name } = machine;
  const empty =
    !systems.length &&
    !pools.length &&
    !hasFolders(unmatched) &&
    !unmatchedDisks.length;
  return (
    <SectionCard
      title={
        <Link
          href={machinePath(id, "storage")}
          className="inline-flex items-center gap-1.5 rounded-sm outline-none hover:underline underline-offset-4 focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:relative pointer-coarse:after:absolute pointer-coarse:after:-inset-x-2 pointer-coarse:after:-inset-y-2.5"
        >
          {name}
          <ChevronRightIcon
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground"
          />
        </Link>
      }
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
                  detail={mountLabel(
                    group.fsType,
                    group.path === "/" ? "/" : undefined,
                  )}
                  disks={group.disks}
                  href={storagePath(id, parent)}
                  amount={capacity(one.usage, !one.level && !!one.parts)}
                  state={
                    !one.parts ? (
                      "Read-only"
                    ) : one.level ? (
                      <Warning critical={one.level === "critical"}>
                        Almost full
                      </Warning>
                    ) : undefined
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
                  detail={mountLabel("zfs", pool.mountPath)}
                  disks={group.disks}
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
        {unmatchedDisks.length > 0 && (
          <div role="group" aria-label={`Unmatched disks on ${name}`}>
            <h3 className="px-0 pt-4 pb-1 text-compact font-semibold text-muted-foreground">
              Unmatched disks
            </h3>
            <List>
              {unmatchedDisks.map(
                ({ disk, label, level }) =>
                  "id" in disk && (
                    <Row
                      key={disk.id}
                      icon={HardDriveIcon}
                      href={diskPath(id, disk.id)}
                      name={disk.name}
                      detail={disk.model}
                      amount={disk.sizeBytes > 0 && formatBytes(disk.sizeBytes)}
                      state={
                        level ? (
                          <Warning critical={level === "critical"}>
                            {label}
                          </Warning>
                        ) : (
                          label
                        )
                      }
                    />
                  ),
              )}
            </List>
          </div>
        )}
        {hasFolders(unmatched) && (
          <div role="group" aria-label={`Unmatched folders on ${name}`}>
            <h3 className="px-0 pt-4 pb-1 text-compact font-semibold text-muted-foreground">
              Unmatched folders
            </h3>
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
    <div className="ml-2 mb-2 border-l border-border/60 pl-4">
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

function capacity(usage: Usage, withPercent = false) {
  if (usage.totalBytes <= 0) return undefined;
  const { used, total } = formatCapacity(usage);
  return withPercent
    ? `${used} of ${total} · ${formatPercent(share(usage))}`
    : `${used} of ${total}`;
}

function Warning({
  critical,
  children,
}: {
  critical?: boolean;
  children: ReactNode;
}) {
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1.5 font-medium whitespace-nowrap",
        critical ? "text-destructive" : "text-warning",
      )}
    >
      <LevelIcon level={critical ? "critical" : "warning"} />
      {children}
    </span>
  );
}

/** Group healthy drives on one line while naming each drive that needs attention. */
function DiskSummary({ disks }: { disks: StorageDisk[] }) {
  if (!disks.length) return <>Backing disk unknown</>;
  const groups = Map.groupBy(disks, (item) => item.label);
  return (
    <>
      {[...groups].map(([label, items]) => {
        const { level } = items[0]!;
        return (
          <span
            key={label}
            className="flex min-w-0 flex-wrap items-baseline gap-x-2"
          >
            <span className="min-w-0 text-foreground [overflow-wrap:anywhere]">
              <span className="text-muted-foreground">
                {items.length === 1 ? "Disk" : "Disks"}{" "}
              </span>
              {items.map(({ disk }) => disk.name).join(", ")}
            </span>
            <span
              className={cn(
                "inline-flex items-center gap-1",
                level === "critical" && "font-medium text-destructive",
                level === "warning" && "font-medium text-warning",
              )}
            >
              {level && <LevelIcon level={level} className="size-3.5" />}
              {label}
            </span>
          </span>
        );
      })}
    </>
  );
}

function Row({
  icon: Icon,
  href,
  name,
  detail,
  disks,
  amount,
  state,
}: {
  icon: LucideIcon;
  href: string;
  name: ReactNode;
  detail?: string;
  disks?: StorageDisk[];
  amount: ReactNode;
  state: ReactNode;
}) {
  return (
    <li className="relative isolate flex min-h-12 items-center gap-x-3 px-0 py-2 before:pointer-events-none before:absolute before:-inset-x-2 before:inset-y-0 before:-z-10 before:rounded-lg before:transition-colors hover:before:bg-hover active:before:bg-active">
      <Icon aria-hidden className="size-4 shrink-0 text-muted-foreground" />
      <div
        className={cn(
          "grid min-w-0 grow grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 @xl:grid-cols-[minmax(0,1fr)_10rem_9rem]",
          disks && "@3xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_10rem_9rem]",
        )}
      >
        <div className="min-w-0 [overflow-wrap:anywhere] @max-xs:col-span-full">
          <Link
            href={href}
            className="font-medium outline-none after:absolute after:-inset-x-2 after:inset-y-0 focus-visible:after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
          >
            {name}
          </Link>
          {detail && <p className="text-sm text-muted-foreground">{detail}</p>}
        </div>
        {(amount || state) && (
          <div className="@max-xs:col-span-full @max-xs:flex @max-xs:flex-wrap @max-xs:items-center @max-xs:justify-between @max-xs:gap-x-3 @max-xs:gap-y-0.5 @xs:contents">
            {amount && (
              <span className="col-start-1 row-start-2 text-sm text-muted-foreground tabular-nums @xl:col-start-[-3] @xl:row-start-1 @xl:text-right">
                {amount}
              </span>
            )}
            {state && (
              <span className="col-start-[-2] row-span-2 row-start-1 flex shrink-0 items-center justify-end whitespace-nowrap text-right text-sm text-muted-foreground tabular-nums @xl:row-span-1">
                {state}
              </span>
            )}
          </div>
        )}
        {disks && (
          <div className="col-span-full flex min-w-0 flex-col gap-1 text-sm text-muted-foreground @3xl:col-span-1 @3xl:col-start-2 @3xl:row-start-1">
            <DiskSummary disks={disks} />
          </div>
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
