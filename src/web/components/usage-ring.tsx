import { cn } from "cn";
import type { Usage } from "@/core/types.ts";
import { LevelIcon } from "@/web/components/notes.tsx";
import {
  type UsageAmount,
  usageLevel,
  usageValue,
} from "@/web/components/usage-bar.tsx";
import {
  formatBytes,
  formatCapacity,
  formatMemory,
  formatPercent,
} from "@/web/format.ts";
import {
  type Part,
  type PartKind,
  partKinds,
  type Storage,
  visibleParts,
} from "@/web/usage-parts.ts";

/** The stroke fits inside the viewBox. Flat ends make even small percentages proportional. */
const ringSize = 64;
const ringRadius = 26;
const ringStroke = 6;
const ringCircumference = 2 * Math.PI * ringRadius;

export type RingArc = {
  kind: PartKind | "plain";
  /** Where the arc starts on the ring, from 0 to 1 clockwise from the top. */
  start: number;
  /** How much of the whole circle it covers, from 0 to 1. */
  length: number;
};

/**
 * The arcs of a ring that is full to `value`, from 0 to 1. Small parts give their room to the large
 * ones, as on the bars of other pages. A ring without parts is one plain arc.
 */
export function ringArcs(parts: Part[] | undefined, value: number): RingArc[] {
  const clamped = Math.min(Math.max(value, 0), 1);
  if (clamped <= 0) return [];
  if (!parts || parts.length === 0) {
    return [{ kind: "plain", start: 0, length: clamped }];
  }
  const drawn = visibleParts(parts, clamped);
  const total = drawn.reduce((sum, one) => sum + one.amount, 0);
  if (total <= 0) return [{ kind: "plain", start: 0, length: clamped }];
  const arcs: RingArc[] = [];
  let start = 0;
  for (const { kind, amount } of drawn) {
    const length = (amount / total) * clamped;
    if (length <= 0) continue;
    arcs.push({ kind, start, length });
    start += length;
  }
  return arcs;
}

/** What a screen reader hears for one ring, before the breakdown of its parts. */
export function ringDescription({
  label,
  value,
  usage,
  memory,
  level,
  isPending = false,
}: {
  label: string;
  value: number;
  usage?: Usage;
  memory?: Usage;
  level?: "warning" | "critical";
  isPending?: boolean;
}): string {
  if (isPending) return `${label}: not known yet`;
  const percent = formatPercent(Math.min(Math.max(value, 0), 1));
  const full = level ? " full" : "";
  const bytes = usage ?? memory;
  const capacity = bytes && formatCapacity(bytes, !!memory);
  const amount = capacity ? `, ${capacity.used} of ${capacity.total}` : "";
  return `${label}: ${percent}${full}${amount}`;
}

const partStroke: Record<PartKind, string> = {
  apps: "stroke-part-apps",
  vms: "stroke-part-vms",
  files: "stroke-part-files",
  snapshots: "stroke-part-snapshots",
  system: "stroke-part-system",
  other: "stroke-part-system",
  reserved: "stroke-part-system",
};

/** In the place of a number that is on its way. */
const Pending = () => (
  <>
    <span aria-hidden>–</span>
    <span className="sr-only">not known yet</span>
  </>
);

export type UsageRingProps = {
  label: string;
  /** What it consists of, in the unit of the amount. */
  parts?: Part[];
  /** The numbers are on their way. Until then, the ring stands empty without them. */
  isPending?: boolean;
  className?: string;
} & UsageAmount;

/** How much of something is in use, as a labeled ring with the number inside. */
export function UsageRing({
  label,
  parts,
  isPending = false,
  className,
  ...amount
}: UsageRingProps) {
  const value = isPending ? 0 : Math.min(Math.max(usageValue(amount), 0), 1);
  const level = usageLevel(amount);
  const arcs = isPending ? [] : ringArcs(parts, value);
  const format = amount.usage
    ? formatBytes
    : amount.memory
      ? formatMemory
      : formatPercent;
  const bytes = amount.usage ?? amount.memory;
  const capacity =
    bytes && !isPending && formatCapacity(bytes, !!amount.memory);
  const display = isPending ? "–" : formatPercent(value);
  const pathBreak = label.lastIndexOf("/") + 1;
  const description = ringDescription({
    label,
    value,
    usage: amount.usage,
    memory: amount.memory,
    level,
    isPending,
  });

  return (
    <div
      className={cn(
        "@container/ring flex min-w-0 flex-col items-center gap-1.5 text-center",
        className,
      )}
    >
      <div
        role="img"
        aria-label={description}
        className="relative size-16 shrink-0"
      >
        <svg
          viewBox={`0 0 ${ringSize} ${ringSize}`}
          aria-hidden
          className="size-full -rotate-90"
        >
          <circle
            cx={ringSize / 2}
            cy={ringSize / 2}
            r={ringRadius}
            fill="none"
            strokeWidth={ringStroke}
            className="stroke-foreground/10 forced-colors:stroke-[GrayText]"
          />
          {!isPending &&
            arcs.map((arc, index) => {
              const look =
                level === "critical"
                  ? "stroke-destructive"
                  : level === "warning"
                    ? "stroke-warning"
                    : arc.kind === "plain"
                      ? "stroke-foreground/55"
                      : partStroke[arc.kind];
              return (
                <circle
                  key={index}
                  cx={ringSize / 2}
                  cy={ringSize / 2}
                  r={ringRadius}
                  fill="none"
                  strokeWidth={ringStroke}
                  strokeLinecap="butt"
                  strokeDasharray={`${arc.length * ringCircumference} ${ringCircumference}`}
                  strokeDashoffset={-arc.start * ringCircumference}
                  className={cn(
                    look,
                    "transition-[stroke-dasharray,stroke-dashoffset] duration-500 forced-colors:stroke-[CanvasText]",
                  )}
                />
              );
            })}
        </svg>
        <span
          aria-hidden
          className={cn(
            "absolute inset-0 grid place-items-center text-sm leading-none font-semibold tracking-tight",
            level === "warning" && "text-warning",
            level === "critical" && "text-destructive",
          )}
        >
          {display}
        </span>
        {isPending && <span className="sr-only">not known yet</span>}
      </div>
      <span
        aria-hidden
        className={cn(
          "flex max-w-full flex-col items-center justify-center gap-y-0.5 text-xs leading-4",
          level === "warning" && "text-warning",
          level === "critical" && "text-destructive",
          !level && "text-foreground",
        )}
      >
        <span className="min-w-0 max-w-full [overflow-wrap:anywhere]">
          {pathBreak > 1 ? (
            <>
              {label.slice(0, pathBreak)}
              <wbr />
              {label.slice(pathBreak)}
            </>
          ) : (
            label
          )}
        </span>
        {capacity && (
          <span className="max-w-full text-muted-foreground tabular-nums">
            <span className="whitespace-nowrap">{capacity.used}</span>{" "}
            <span className="block whitespace-nowrap @[7rem]/ring:inline">
              of {capacity.total}
            </span>
          </span>
        )}
        {level && (
          <span className="inline-flex items-center gap-1 font-medium">
            <LevelIcon level={level} className="size-3.5" />
            full
          </span>
        )}
      </span>
      {parts && parts.length > 0 && (
        <ul className="sr-only forced-colors:not-sr-only forced-colors:max-w-full forced-colors:text-xs forced-colors:[overflow-wrap:anywhere]">
          {parts.map(({ kind, amount }) => (
            <li key={kind}>
              {partKinds[kind].name} {isPending ? <Pending /> : format(amount)}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** A pool or a file system. */
export function StorageRing({
  storage: { name, usage, level, parts, isPool },
  className,
}: {
  storage: Storage;
  className?: string;
}) {
  return parts ? (
    <UsageRing
      label={isPool ? `Pool · ${name}` : name}
      usage={usage}
      level={level}
      parts={parts}
      className={className}
    />
  ) : (
    <UsageRing
      label={`${name} (read-only)`}
      usage={usage}
      level={null}
      className={className}
    />
  );
}
