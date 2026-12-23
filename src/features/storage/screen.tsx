import { HardDriveIcon } from "lucide-react";
import { useEffect } from "react";
import { EarlierStatesCard } from "./earlier-states-card.tsx";
import { PoolCard } from "./pool-card.tsx";
import { SharesCard } from "./shares-card.tsx";
import type { Machine } from "@/core/types.ts";
import { EmptyState } from "@/web/components/notes.tsx";
import { NothingFrom, OutdatedNote } from "@/web/components/outdated-note.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { Card } from "@/web/components/section-card.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { useDen } from "@/web/live.ts";
import { poolLevel, useOutdated } from "@/web/problems.ts";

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
          ?.filter(({ id }) => has([...shares, ...snapshots], id))
          .map(({ id, name }) => (
            <div key={id} className="grid items-start gap-4 lg:grid-cols-2">
              {has(shares, id) && (
                <SharesCard
                  shares={shares.filter((one) => one.machineId === id)}
                  machine={isSingle ? undefined : name}
                />
              )}
              {has(snapshots, id) && (
                <EarlierStatesCard
                  schedules={snapshots.filter((one) => one.machineId === id)}
                  machine={isSingle ? undefined : name}
                />
              )}
            </div>
          ))}
      </div>
    </>
  );
}

function MachineNote({ machine: { id, name } }: { machine: Machine }) {
  const outdated = useOutdated(id);
  return outdated && <OutdatedNote machine={name} outdated={outdated} />;
}
