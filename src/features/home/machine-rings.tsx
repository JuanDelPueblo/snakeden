import { cn } from "cn";
import type { Machine } from "@/core/types.ts";
import { useBusy } from "@/web/busy.ts";
import { useDen } from "@/web/live.ts";
import { memoryParts, processorParts, storageOf } from "@/web/usage-parts.ts";
import { StorageRing, UsageRing } from "./usage-ring.tsx";

/**
 * How busy a machine is and how full its storage is, one ring for each. Its pools say more than its
 * file systems. Nothing when nobody knows any of it. The page needs a `MachineUsageLegend`.
 */
export function MachineRings({
  machine,
  className,
}: {
  machine: Machine;
  className?: string;
}) {
  const busy = useBusy(machine);
  const storage = storageOf(machine, useDen("pools") ?? [], true);
  if (storage.length === 0 && !busy) return null;
  return (
    <div
      className={cn(
        "pointer-events-none grid grid-cols-[repeat(auto-fill,minmax(min(100%,5rem),1fr))] items-start gap-x-1 gap-y-3",
        className,
      )}
    >
      {busy && (
        <>
          <UsageRing
            label="Processor"
            value={busy.cores / busy.threads}
            parts={processorParts(busy)}
            isPending={busy.isPending}
          />
          <UsageRing
            label="Memory"
            memory={busy.memory}
            parts={memoryParts(busy)}
            isPending={busy.isPending}
          />
        </>
      )}
      {storage.map((one) => (
        <StorageRing key={one.name} storage={one} />
      ))}
    </div>
  );
}
