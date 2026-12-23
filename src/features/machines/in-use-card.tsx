import type { Machine, MachineLoad } from "@/core/types.ts";
import { StorageBar } from "@/web/components/machine-usage.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { PartsBar, UsageHead } from "@/web/components/usage-bar.tsx";
import { UsageChart } from "@/web/components/usage-chart.tsx";
import { share } from "@/web/format.ts";
import { useDen, useLoad } from "@/web/live.ts";
import { memoryParts, processorParts, storageOf } from "@/web/usage-parts.ts";

/** How busy the machine is and was, and how full its file systems are. The pools have a card of their own. */
export function InUseCard({
  machine,
  isRestarting,
}: {
  machine: Machine;
  isRestarting: boolean;
}) {
  const load = useLoad(machine.id);
  const isOld = machine.online === false;
  const storage = storageOf(machine, [], false);
  const isBusyKnown = !isOld && load?.memory !== undefined;
  if (!isBusyKnown && storage.length === 0) return null;
  return (
    <SectionCard
      id="in-use"
      title="In use"
      description={isOld && !isRestarting && "Before the machine went offline"}
    >
      <div className="flex flex-col gap-5">
        {/* How busy a machine was before it went offline says nothing. */}
        {isBusyKnown && <Busy load={load} />}
        {storage.map((one) => (
          <StorageBar key={one.name} storage={one} withAmounts />
        ))}
      </div>
    </SectionCard>
  );
}

function Busy({ load }: { load: MachineLoad }) {
  const { machineId, cores, threads, memory } = load;
  const past = useDen("pastLoads")?.find((one) => one.machineId === machineId);
  const processor =
    cores !== undefined && threads ? cores / threads : undefined;
  return (
    <div className="grid gap-x-6 gap-y-5 @md:grid-cols-2">
      {processor !== undefined && (
        <div className="min-w-0">
          <UsageHead label="Processor" value={processor} />
          <UsageChart
            past={past?.processor ?? []}
            highest={past?.highest.processor ?? 0}
            now={processor}
          />
          <PartsBar
            value={processor}
            parts={processorParts(load)}
            withAmounts
          />
        </div>
      )}
      {memory && (
        <div className="min-w-0">
          <UsageHead label="Memory" memory={memory} />
          <UsageChart
            past={past?.memory ?? []}
            highest={past?.highest.memory ?? 0}
            now={share(memory)}
          />
          <PartsBar memory={memory} parts={memoryParts(load)} withAmounts />
        </div>
      )}
    </div>
  );
}
