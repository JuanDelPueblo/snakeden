import { ArchiveIcon, HardDriveIcon } from "lucide-react";
import { useEffect } from "react";
import { EarlierStatesCard } from "./earlier-states-card.tsx";
import { PoolCard } from "./pool-card.tsx";
import { SharesCard } from "./shares-card.tsx";
import { lastBackup } from "./words.ts";
import type { Machine } from "@/core/types.ts";
import { List, ListRow } from "@/web/components/list.tsx";
import { EmptyState, LevelIcon } from "@/web/components/notes.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { NothingFrom, OutdatedNote } from "@/web/components/outdated-note.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { Card } from "@/web/components/section-card.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { useDen } from "@/web/live.ts";
import { backupsPath } from "@/web/paths.ts";
import { poolLevel, useOutdated, useProblems } from "@/web/problems.ts";

export default function StorageScreen() {
  const pools = useDen("pools");
  const shares = useDen("shares") ?? [];
  const snapshots = useDen("snapshots") ?? [];
  const machines = useDen("machines");
  const known = pools !== undefined;
  const all = [...(pools ?? []), ...shares, ...snapshots];
  const isEmpty = known && all.length === 0;
  const has = (list: { machineId: string }[], id: string) =>
    list.some(({ machineId }) => machineId === id);
  const isSingle = new Set(all.map(({ machineId }) => machineId)).size === 1;
  // Those that need a look come first.
  const sorted = pools?.toSorted(
    (a, b) => Number(!poolLevel(a)) - Number(!poolLevel(b)),
  );

  // The browser looks for the pool in the address before it is on the page.
  useEffect(() => {
    const id = decodeURIComponent(location.hash.slice(1));
    if (known && id) document.getElementById(id)?.scrollIntoView();
  }, [known]);

  return (
    <>
      <PageHeader title="Storage" />
      <BackupsLink />
      {!pools && <CardSkeleton />}
      {isEmpty && (
        <NothingFrom capability="storage">
          <Card>
            <EmptyState icon={<HardDriveIcon />} title="No storage" />
          </Card>
        </NothingFrom>
      )}
      <div className="flex flex-col gap-4">
        {machines
          ?.filter(({ id }) => has(all, id))
          .map((machine) => (
            <MachineNote key={machine.id} machine={machine} />
          ))}
        {sorted?.map((pool) => (
          <PoolCard
            key={pool.id}
            pool={pool}
            machine={machines?.find(({ id }) => id === pool.machineId)}
          />
        ))}
        {machines
          ?.filter(
            ({ id, canChange }) =>
              has([...shares, ...snapshots], id) ||
              // Whoever has a pool can share something from it.
              (canChange && has(pools ?? [], id)),
          )
          .map((machine) => {
            const { id, name, canChange } = machine;
            return (
              <div key={id} className="grid items-start gap-4 lg:grid-cols-2">
                {(has(shares, id) || canChange) && (
                  <SharesCard
                    shares={shares.filter((one) => one.machineId === id)}
                    machine={machine}
                    machineName={isSingle ? undefined : name}
                  />
                )}
                {has(snapshots, id) && (
                  <EarlierStatesCard
                    schedules={snapshots.filter((one) => one.machineId === id)}
                    machine={isSingle ? undefined : name}
                  />
                )}
              </div>
            );
          })}
      </div>
    </>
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
    <Card className="mb-4">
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

function MachineNote({ machine: { id, name } }: { machine: Machine }) {
  const outdated = useOutdated(id);
  return outdated && <OutdatedNote machine={name} outdated={outdated} />;
}
