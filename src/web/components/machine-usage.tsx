import { cn } from "cn";
import type { Machine } from "@/core/types.ts";
import { UsageBar } from "@/web/components/usage-bar.tsx";
import { useDen } from "@/web/live.ts";

/**
 * How busy a machine is and how full its storage is, as many next to each other as fit. Its pools take
 * the place of its disks, because they are the same space. Nothing when nobody knows any of it.
 */
export function MachineUsage({
  machine,
  withPools = true,
  className,
}: {
  machine: Machine;
  /** Turn this off where the pools have a place of their own. */
  withPools?: boolean;
  className?: string;
}) {
  const { id, online, cpuUse, memory, disks = [] } = machine;
  const pools = useDen("pools")?.filter((pool) => pool.machineId === id) ?? [];
  const isBusyKnown = online !== false;
  // A pool that could not be opened since the den started has no size.
  const sized = pools.filter(({ usage }) => usage.totalBytes > 0);
  const storage = pools.length === 0 ? disks : withPools ? sized : [];
  if (
    storage.length === 0 &&
    !(isBusyKnown && (cpuUse !== undefined || memory))
  ) {
    return null;
  }
  return (
    <div
      className={cn(
        "grid text-foreground grid-cols-[repeat(auto-fit,minmax(min(14rem,100%),1fr))] gap-x-6 gap-y-3",
        className,
      )}
    >
      {/* How busy a machine was before it went offline says nothing. */}
      {isBusyKnown && cpuUse !== undefined && (
        <UsageBar label="Processor" value={cpuUse} />
      )}
      {isBusyKnown && memory && <UsageBar label="Memory" memory={memory} />}
      {storage.map(({ name, usage }) => (
        <UsageBar key={name} label={name} usage={usage} />
      ))}
    </div>
  );
}
