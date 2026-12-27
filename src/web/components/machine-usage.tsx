import { cn } from "cn";
import type { Machine } from "@/core/types.ts";
import { UsageBar, UsageLegend } from "@/web/components/usage-bar.tsx";
import { share } from "@/web/format.ts";
import { busyOf, useBusy } from "@/web/busy.ts";
import { useDen } from "@/web/live.ts";
import {
  memoryParts,
  type PartKind,
  processorParts,
  type Storage,
  storageOf,
} from "@/web/usage-parts.ts";

import { StorageRing, UsageRing } from "./usage-ring.tsx";

/** Home and Machines use the same scale, labels and capacity units. */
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
    <div className={cn("@container min-w-0 pointer-events-none", className)}>
      <div
        className={cn(
          "grid grid-cols-2 items-start gap-x-1 gap-y-4 @[16rem]:grid-cols-3 @[21rem]:grid-cols-4 @[30rem]:grid-cols-5",
          // Leave room for the processor and memory columns when a machine is offline.
          !busy && "@[16rem]:[&>:first-child]:col-start-3",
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
    </div>
  );
}

/** A pool or a file system. */
export function StorageBar({
  storage: { name, usage, level, parts },
  withAmounts,
}: {
  storage: Storage;
  withAmounts?: boolean;
}) {
  return parts ? (
    <UsageBar label={name} {...{ usage, level, parts, withAmounts }} />
  ) : (
    <UsageBar label={`${name} (read-only)`} value={share(usage)} />
  );
}

/** Show only the colors used by these machines. */
export function MachineUsageLegend({
  machines,
  className,
}: {
  machines: Machine[];
  className?: string;
}) {
  const loads = useDen("loads") ?? [];
  const pools = useDen("pools") ?? [];
  const [apps, vms] = [useDen("apps"), useDen("vms")];
  const kinds = new Set<PartKind>(
    machines.flatMap((machine) => {
      const load = loads.find(({ machineId }) => machineId === machine.id);
      const busy = busyOf(machine, load, { apps, vms });
      return [
        ...(busy ? [...processorParts(busy), ...memoryParts(busy)] : []),
        ...storageOf(machine, pools, true).flatMap(({ parts = [] }) => parts),
      ].map(({ kind }) => kind);
    }),
  );
  return <UsageLegend kinds={kinds} className={className} />;
}
