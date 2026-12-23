import type { Machine } from "@/core/types.ts";
import { StorageBar } from "@/web/components/machine-usage.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { PartsBar, UsageHead } from "@/web/components/usage-bar.tsx";
import { UsageChart } from "@/web/components/usage-chart.tsx";
import { share } from "@/web/format.ts";
import { type Busy, useBusy } from "@/web/busy.ts";
import { useDen } from "@/web/live.ts";
import { memoryParts, processorParts, storageOf } from "@/web/usage-parts.ts";

/** How busy the machine is and was, and how full its file systems are. The pools have a card of their own. */
export function InUseCard({
  machine,
  isRestarting,
}: {
  machine: Machine;
  isRestarting: boolean;
}) {
  const busy = useBusy(machine);
  const isOld = machine.online === false;
  const storage = storageOf(machine, [], false);
  if (!busy && storage.length === 0) return null;
  return (
    <SectionCard
      id="in-use"
      title="In use"
      description={isOld && !isRestarting && "Before the machine went offline"}
    >
      <div className="flex flex-col gap-5">
        {busy && <Charts busy={busy} />}
        {storage.map((one) => (
          <StorageBar key={one.name} storage={one} withAmounts />
        ))}
      </div>
    </SectionCard>
  );
}

function Charts({ busy }: { busy: Busy }) {
  const { machineId, cores, threads, memory, isPending } = busy;
  const past = useDen("pastLoads")?.find((one) => one.machineId === machineId);
  const processor = cores / threads;
  const now = (value: number) => (isPending ? undefined : value);
  return (
    <div className="grid gap-x-6 gap-y-5 @md:grid-cols-2">
      <div className="min-w-0">
        <UsageHead label="Processor" value={processor} isPending={isPending} />
        <UsageChart
          past={past?.processor ?? []}
          highest={past?.highest.processor ?? 0}
          now={now(processor)}
        />
        <PartsBar
          value={processor}
          parts={processorParts(busy)}
          {...{ isPending, withAmounts: true }}
        />
      </div>
      <div className="min-w-0">
        <UsageHead label="Memory" memory={memory} isPending={isPending} />
        <UsageChart
          past={past?.memory ?? []}
          highest={past?.highest.memory ?? 0}
          now={now(share(memory))}
        />
        <PartsBar
          memory={memory}
          parts={memoryParts(busy)}
          {...{ isPending, withAmounts: true }}
        />
      </div>
    </div>
  );
}
