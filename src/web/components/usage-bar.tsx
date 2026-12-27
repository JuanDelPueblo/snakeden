import { cn } from "cn";
import type { Level, Usage } from "@/core/types.ts";
import { LevelIcon } from "@/web/components/notes.tsx";
import {
  formatBytes,
  formatCapacity,
  formatMemory,
  formatPercent,
  needsCapacityPrecision,
  share,
} from "@/web/format.ts";
import {
  type Part,
  type PartKind,
  partKinds,
  visibleParts,
} from "@/web/usage-parts.ts";

export type UsageAmount =
  /**
   * Space on a disk. Only this can turn amber and red, because only space runs out for good. `level`
   * sets the color when the machine knows how full the disk is. Null means it has room.
   */
  | { usage: Usage; level?: Level | null; memory?: never; value?: never }
  | { memory: Usage; usage?: never; value?: never }
  /** From 0 to 1, for a plain share such as the processor. */
  | { value: number; usage?: never; memory?: never };

type UsageBarProps = {
  label: string;
  /** What it consists of, in the unit of the amount. */
  parts?: Part[];
  /** Says the name and amount of each part below the bar. Without it, a `UsageLegend` has to be near. */
  withAmounts?: boolean;
  /** The numbers are on their way. Until then, all of it stands without them. */
  isPending?: boolean;
  className?: string;
} & UsageAmount;

/** In the place of a number that is on its way. */
const Pending = () => (
  <>
    <span aria-hidden>–</span>
    <span className="sr-only">not known yet</span>
  </>
);

/** How much of something is in use, always with the numbers next to the bar. */
export function UsageBar({ className, ...props }: UsageBarProps) {
  return (
    <div className={cn("min-w-0", className)}>
      <UsageHead {...props} />
      <PartsBar {...props} />
    </div>
  );
}

export const usageValue = ({ usage, memory, value = 0 }: UsageAmount) =>
  usage || memory ? share((usage ?? memory)!) : value;

/** Undefined while there is enough space. */
export function usageLevel(
  amount: UsageAmount,
): "warning" | "critical" | undefined {
  if (!amount.usage) return undefined;
  const value = share(amount.usage);
  if (amount.level === undefined) {
    return value < 0.85 ? undefined : value < 0.95 ? "warning" : "critical";
  }
  if (amount.level === null) return undefined;
  return amount.level === "critical" ? "critical" : "warning";
}

/** What it is and how much of it is in use, for a bar or a chart below. */
export function UsageHead({
  label,
  isPending = false,
  ...amount
}: { label: string; isPending?: boolean } & UsageAmount) {
  const bytes = isPending ? undefined : (amount.usage ?? amount.memory);
  const capacity = bytes && formatCapacity(bytes, !!amount.memory);
  const level = usageLevel(amount);
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3">
      <span className="min-w-0 text-muted-foreground [overflow-wrap:anywhere]">
        {label}
      </span>
      <span className="inline-flex items-center gap-1.5">
        {capacity && (
          <span>
            {capacity.used}
            <span className="text-muted-foreground"> of {capacity.total}</span>
          </span>
        )}
        <span
          className={cn(
            "inline-flex items-center gap-1 font-medium",
            level === "warning" && "text-warning",
            level === "critical" && "text-destructive",
          )}
        >
          {level && <LevelIcon level={level} />}
          {isPending ? <Pending /> : formatPercent(usageValue(amount))}
          {level && " full"}
        </span>
      </span>
    </div>
  );
}

export function PartsBar({
  parts = [],
  withAmounts = false,
  isPending = false,
  ...amount
}: Pick<UsageBarProps, "parts" | "withAmounts" | "isPending"> & UsageAmount) {
  const level = usageLevel(amount);
  const drawn = isPending ? [] : visibleParts(parts, usageValue(amount));
  const total = drawn.reduce((sum, one) => sum + one.amount, 0) || 1;
  const bytes = amount.usage ?? amount.memory;
  const precise = bytes
    ? needsCapacityPrecision(bytes, Boolean(amount.memory))
    : false;
  const format = amount.usage
    ? (partAmount: number) => formatBytes(partAmount, precise)
    : amount.memory
      ? (partAmount: number) => formatMemory(partAmount, precise)
      : formatPercent;
  return (
    <>
      <div
        aria-hidden
        className={cn(
          "mt-1.5 overflow-hidden rounded-full bg-foreground/10 forced-colors:border",
          withAmounts ? "h-3" : "h-2",
          level === "warning" && "ring-1 ring-warning/80",
          level === "critical" && "ring-1 ring-destructive/80",
        )}
      >
        <div
          className={cn(
            "flex h-full gap-0.5 overflow-hidden rounded-full transition-[width] duration-500",
            usageValue(amount) > 0 && "min-w-0.75",
          )}
          style={{ width: `${usageValue(amount) * 100}%` }}
        >
          {parts.length === 0 && (
            <span className="grow bg-foreground/55 forced-colors:bg-[CanvasText]!" />
          )}
          {drawn.map(({ kind, amount }) => (
            <span
              key={kind}
              className={cn(
                "min-w-0.5 basis-0 transition-[flex-grow] duration-500 forced-colors:bg-[CanvasText]!",
                partKinds[kind].color,
              )}
              // Together at least 1, or they leave some of the room free.
              style={{ flexGrow: (amount / total) * 100 || 1 }}
            />
          ))}
        </div>
      </div>
      {parts.length > 0 && (
        <ul
          className={
            // Columns of a fixed width, or a longer number would move the page.
            withAmounts
              ? "mt-2 grid grid-cols-[repeat(auto-fill,minmax(min(100%,8.5rem),1fr))] gap-x-3 gap-y-1 whitespace-nowrap"
              : "sr-only forced-colors:not-sr-only forced-colors:mt-2 forced-colors:flex forced-colors:flex-wrap forced-colors:gap-x-4 forced-colors:gap-y-1"
          }
        >
          {parts.map(({ kind, amount }) => (
            <li key={kind} className="inline-flex items-center gap-1.5">
              <Swatch kind={kind} />
              <span className="text-muted-foreground">
                {partKinds[kind].name}
              </span>{" "}
              {isPending ? <Pending /> : format(amount)}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

const Swatch = ({ kind }: { kind: PartKind }) => (
  <span
    aria-hidden
    className={cn(
      "size-2.5 shrink-0 rounded-xs forced-colors:hidden",
      partKinds[kind].color,
    )}
  />
);

/** The names of the colours, for all bars of a page or a card that don't say their amounts. */
export function UsageLegend({
  kinds,
  className,
}: {
  kinds: ReadonlySet<PartKind>;
  className?: string;
}) {
  // One colour says nothing that the label of the bar doesn't.
  if (kinds.size < 2) return null;
  // Both have the same colour.
  const isMixed = kinds.has("system") && kinds.has("other");
  return (
    <ul
      // Each bar says it to screen readers by itself.
      aria-hidden
      className={cn(
        "flex flex-wrap gap-x-4 gap-y-1 text-[0.8125rem] text-muted-foreground",
        className,
      )}
    >
      {(Object.keys(partKinds) as PartKind[])
        .filter((kind) => kinds.has(kind) && !(isMixed && kind === "other"))
        .map((kind) => (
          <li key={kind} className="inline-flex items-center gap-1.5">
            <Swatch kind={kind} />
            {isMixed && kind === "system"
              ? "System and other"
              : partKinds[kind].name}
          </li>
        ))}
    </ul>
  );
}
