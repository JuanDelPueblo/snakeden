import { HardDriveIcon } from "lucide-react";
import { useEffect } from "react";
import { PoolCard } from "./pool-card.tsx";
import type { Machine } from "@/core/types.ts";
import { EmptyState } from "@/web/components/notes.tsx";
import { NothingFrom, OutdatedNote } from "@/web/components/outdated-note.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { ProblemList } from "@/web/components/problem-list.tsx";
import { Card } from "@/web/components/section-card.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { useDen } from "@/web/live.ts";
import { poolLevel, useOutdated, useProblems } from "@/web/problems.ts";

const here = "/storage";

export default function StorageScreen() {
  const pools = useDen("pools");
  const machines = useDen("machines");
  const known = pools !== undefined;
  // Those that need a look come first.
  const sorted = pools?.toSorted(
    (a, b) => Number(!poolLevel(a)) - Number(!poolLevel(b)),
  );
  // Such as a backup that is stuck. No card below has a place for it.
  const ownProblems = useProblems().filter(({ href }) => href === here);

  // The browser looks for the pool in the address before it is on the page.
  useEffect(() => {
    const id = decodeURIComponent(location.hash.slice(1));
    if (known && id) document.getElementById(id)?.scrollIntoView();
  }, [known]);

  return (
    <>
      <PageHeader title="Storage" />
      {!pools && <CardSkeleton />}
      {pools?.length === 0 && (
        <NothingFrom capability="storage">
          <Card>
            <EmptyState icon={<HardDriveIcon />} title="No storage" />
          </Card>
        </NothingFrom>
      )}
      <div className="flex flex-col gap-4">
        {machines
          ?.filter(({ id }) => pools?.some((pool) => pool.machineId === id))
          .map((machine) => (
            <MachineNote key={machine.id} machine={machine} />
          ))}
        {ownProblems.length > 0 && (
          <ProblemList problems={ownProblems} withHeading={false} here={here} />
        )}
        {sorted?.map((pool) => (
          <PoolCard
            key={pool.id}
            pool={pool}
            machine={machines?.find(({ id }) => id === pool.machineId)}
          />
        ))}
      </div>
    </>
  );
}

function MachineNote({ machine: { id, name } }: { machine: Machine }) {
  const outdated = useOutdated(id);
  return outdated && <OutdatedNote machine={name} outdated={outdated} />;
}
