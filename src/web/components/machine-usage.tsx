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

/**
 * How busy a machine is and how full its storage is, as many next to each other as fit. Its pools say more
 * than its file systems. Nothing when nobody knows any of it. The page needs a `MachineUsageLegend`.
 */
export function MachineUsage({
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
        "grid text-foreground grid-cols-[repeat(auto-fit,minmax(min(14rem,100%),1fr))] gap-x-6 gap-y-3",
        className,
      )}
    >
      {busy && (
        <>
          <UsageBar
            label="Processor"
            value={busy.cores / busy.threads}
            parts={processorParts(busy)}
            isPending={busy.isPending}
          />
          <UsageBar
            label="Memory"
            memory={busy.memory}
            parts={memoryParts(busy)}
            isPending={busy.isPending}
          />
        </>
      )}
      {storage.map((one) => (
        <StorageBar key={one.name} storage={one} />
      ))}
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

/** What the colours in the `MachineUsage` of all these machines mean. Name only those that are shown. */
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
