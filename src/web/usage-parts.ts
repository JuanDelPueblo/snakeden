import type {
  Machine,
  MachineLoad,
  MachineSystem,
  Needs,
  Pool,
  Usage,
} from "@/core/types.ts";

export type PartKind =
  "apps" | "vms" | "files" | "snapshots" | "system" | "other" | "reserved";
/** What takes a part of something, in the order in which it always stands. */
export type Part = { kind: PartKind; amount: number };

export const partKinds: Record<PartKind, { name: string; color: string }> = {
  apps: { name: "Apps", color: "bg-part-apps" },
  vms: { name: "VMs", color: "bg-part-vms" },
  files: { name: "Files", color: "bg-part-files" },
  snapshots: { name: "Snapshots", color: "bg-part-snapshots" },
  system: { name: "System", color: "bg-part-system" },
  // Never in one bar with the system, because it stands for what nobody can tell apart from it.
  other: { name: "Other", color: "bg-part-system" },
  reserved: { name: "Reserved", color: "bg-part-reserved" },
};
const order = Object.keys(partKinds) as PartKind[];

/**
 * The parts that have an amount, also when that is 0, because a list that comes and goes would move the page.
 * `rest` gets what is missing to `total`.
 */
function partsOf(
  total: number,
  amounts: Partial<Record<PartKind, number>>,
  rest: PartKind,
): Part[] {
  const known = Object.values(amounts).reduce((sum, one) => sum + one, 0);
  const left = Math.max(0, total - known);
  const all = { ...amounts, [rest]: (amounts[rest] ?? 0) + left };
  return order.flatMap((kind) =>
    all[kind] === undefined ? [] : [{ kind, amount: all[kind] }],
  );
}

/** The least share of a bar that people can see and tell from the next one. */
const leastVisible = 0.01;

/**
 * What to draw of a bar that is full to `value`, from 0 to 1. Small parts would take the room of the large
 * ones, and there is always at least one.
 */
export function visibleParts(parts: Part[], value: number): Part[] {
  const total = parts.reduce((sum, { amount }) => sum + amount, 0);
  if (total === 0) return parts.slice(-1);
  const large = parts.filter(
    ({ amount }) => (amount / total) * value >= leastVisible,
  );
  const largest = parts.toSorted((a, b) => b.amount - a.amount).slice(0, 1);
  return large.length > 0 ? large : largest;
}

const sum = (needs: Needs[], of: (one: Needs) => number | undefined) =>
  needs.reduce((all, one) => all + (of(one) ?? 0), 0);

/** Apps and VMs, as far as there are any that run. */
const amountsOf = (
  { apps, vms }: Pick<MachineLoad, "apps" | "vms">,
  of: (needs: Needs[]) => number,
) => ({
  ...(apps.length > 0 && { apps: of(apps) }),
  ...(vms.length > 0 && { vms: of(vms) }),
});

/** Shares of the whole processor, from 0 to 1. */
export function processorParts(load: MachineLoad): Part[] {
  const { cores = 0, threads = 1 } = load;
  const busy = (needs: Needs[]) => sum(needs, (one) => one.cores) / threads;
  return partsOf(cores / threads, amountsOf(load, busy), "system");
}

export function memoryParts(load: MachineLoad): Part[] {
  const { memory } = load;
  const held = (needs: Needs[]) => sum(needs, (one) => one.memoryBytes);
  return partsOf(memory?.usedBytes ?? 0, amountsOf(load, held), "system");
}

export function poolParts({ contents, usage }: Pool): Part[] {
  const amounts: Partial<Record<PartKind, number>> = {};
  for (const { appId, kind, bytes } of contents) {
    const its = appId ? "apps" : (kind ?? "files");
    amounts[its] = (amounts[its] ?? 0) + bytes;
  }
  const named = contents.reduce((sum, { bytes }) => sum + bytes, 0);
  // Less than that is rounding, as in the list of its contents.
  const isWhole = usage.usedBytes - named <= usage.usedBytes / 100;
  if (contents.length > 0 && isWhole) {
    return order.flatMap((kind) =>
      amounts[kind] === undefined ? [] : [{ kind, amount: amounts[kind] }],
    );
  }
  return partsOf(usage.usedBytes, amounts, "files");
}

type FileSystem = MachineSystem["fileSystems"][number];

export function fileSystemParts({
  path,
  usage,
  appBytes,
  vmBytes,
  isUncounted,
}: FileSystem): Part[] {
  const amounts = {
    ...(appBytes !== undefined && { apps: appBytes }),
    ...(vmBytes !== undefined && { vms: vmBytes }),
  };
  const rest = isUncounted ? "other" : path === "/" ? "system" : "files";
  return partsOf(usage.usedBytes, amounts, rest);
}

export type Storage = {
  name: string;
  isPool?: boolean;
  usage: Usage;
  level?: FileSystem["level"] | null;
  /** Missing for one that nothing can write to. */
  parts?: Part[];
};

/** The pools of a machine, or its file systems when it has none or they have a place of their own. */
export function storageOf(
  { id, system }: Machine,
  pools: Pool[],
  withPools: boolean,
): Storage[] {
  const own = pools.filter(({ machineId }) => machineId === id);
  if (withPools && own.length > 0) {
    return (
      own
        // A pool that could not be opened since the den started has no size.
        .filter(({ usage }) => usage.totalBytes > 0)
        .map((pool) => ({
          isPool: true,
          ...{ name: pool.name, usage: pool.usage, parts: poolParts(pool) },
        }))
    );
  }
  return (system?.fileSystems ?? []).map(fileSystemStorage);
}

export function fileSystemStorage(one: FileSystem): Storage {
  return {
    name: one.path === "/" ? "System disk" : one.path,
    usage: one.usage,
    level: one.level ?? null,
    // One that nothing can write to is often full, which is no problem.
    ...(!one.readOnly && { parts: fileSystemParts(one) }),
  };
}
