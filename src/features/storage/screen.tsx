import { ArchiveIcon, HardDriveIcon } from "lucide-react";
import { SnapshotsCard } from "./snapshots-card.tsx";
import { PoolCard } from "./pool-card.tsx";
import { SharesCard } from "./shares-card.tsx";
import { StorageSection } from "./storage-section.tsx";
import { lastBackup } from "./words.ts";
import type { Machine, Pool, Share, SnapshotSchedule } from "@/core/types.ts";
import { List, ListRow } from "@/web/components/list.tsx";
import { EmptyState, LevelIcon } from "@/web/components/notes.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { NothingFrom, OutdatedNote } from "@/web/components/outdated-note.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { Card, SectionCard } from "@/web/components/section-card.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { useDen } from "@/web/live.ts";
import { usePlace } from "@/web/navigation.ts";
import { backupsPath, machinePath } from "@/web/paths.ts";
import { TextLink } from "@/web/components/text-link.tsx";
import { poolLevel, useOutdated, useProblems } from "@/web/problems.ts";

export default function StorageScreen() {
  const pools = useDen("pools");
  const shares = useDen("shares") ?? [];
  const snapshots = useDen("snapshots") ?? [];
  const machines = useDen("machines");
  const known = pools !== undefined && machines !== undefined;
  // Every machine that can hold storage stays visible, even when it has nothing on it yet.
  const storageMachines =
    machines?.filter(({ capabilities }) => capabilities.includes("storage")) ??
    [];
  const isMultiple = storageMachines.length > 1;

  // The browser looks for the pool in the address before it is on the page.
  usePlace(known, { focusOnEntry: true });

  return (
    <>
      <PageHeader title="Storage" />
      <BackupsLink />
      {!known && <CardSkeleton />}
      {known && storageMachines.length === 0 && (
        <NothingFrom capability="storage">
          <Card>
            <EmptyState icon={<HardDriveIcon />} title="No storage" />
          </Card>
        </NothingFrom>
      )}
      <div className="flex flex-col divide-y divide-border/70 [&>*+*]:pt-8">
        {storageMachines.map((machine) => (
          <MachineStorage
            key={machine.id}
            machine={machine}
            pools={(pools ?? []).filter(
              ({ machineId }) => machineId === machine.id,
            )}
            shares={shares.filter(({ machineId }) => machineId === machine.id)}
            snapshots={snapshots.filter(
              ({ machineId }) => machineId === machine.id,
            )}
            isMultiple={isMultiple}
          />
        ))}
      </div>
    </>
  );
}

function MachineStorage({
  machine,
  pools,
  shares,
  snapshots,
  isMultiple,
}: {
  machine: Machine;
  pools: Pool[];
  shares: Share[];
  snapshots: SnapshotSchedule[];
  isMultiple: boolean;
}) {
  const outdated = useOutdated(machine.id);
  // Those that need a look come first, inside the machine that they belong to.
  const sortedPools = pools.toSorted(
    (a, b) => Number(!poolLevel(a)) - Number(!poolLevel(b)),
  );
  const hasShares = shares.length > 0;
  // Whoever has a pool can share something from it.
  const showsShares =
    hasShares || (machine.canChange === true && sortedPools.length > 0);
  const isEmpty =
    sortedPools.length === 0 && !showsShares && snapshots.length === 0;
  const whose = isMultiple ? machine.name : undefined;

  return (
    <SectionCard
      title={<TextLink href={machinePath(machine.id)}>{machine.name}</TextLink>}
      padded={false}
    >
      <div className="flex flex-col gap-6 pt-3 [&>*+*]:border-t [&>*+*]:border-border/70 [&>*+*]:pt-5">
        {outdated && (
          <OutdatedNote machine={machine.name} outdated={outdated} />
        )}
        {isEmpty && !outdated && (
          <p className="pb-2 text-muted-foreground">
            No pools, shares or snapshots yet.
          </p>
        )}
        {sortedPools.length > 0 && (
          <StorageSection title="Pools" whose={whose} padded={false}>
            <div className="flex flex-col gap-4">
              {sortedPools.map((pool, index) => (
                <PoolCard
                  key={pool.id}
                  pool={pool}
                  machine={machine}
                  className={
                    index > 0 ? "border-t border-border/70 pt-4" : undefined
                  }
                />
              ))}
            </div>
          </StorageSection>
        )}
        {showsShares && (
          <SharesCard shares={shares} machine={machine} whose={whose} />
        )}
        {snapshots.length > 0 && (
          <SnapshotsCard schedules={snapshots} whose={whose} />
        )}
      </div>
    </SectionCard>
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
