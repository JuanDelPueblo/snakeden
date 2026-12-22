import { cn } from "cn";
import type { Usage } from "@/core/types.ts";
import {
  formatBytes,
  formatMemory,
  formatPercent,
  share,
} from "@/web/format.ts";

type Amount =
  /** Space on a disk. Only this turns amber and red, because only space runs out for good. */
  | { usage: Usage; memory?: never; value?: never }
  | { memory: Usage; usage?: never; value?: never }
  /** From 0 to 1, for a plain share such as the processor. */
  | { value: number; usage?: never; memory?: never };

/** How much of something is in use, always with the numbers next to the bar. */
export function UsageBar({
  label,
  compact = false,
  className,
  ...amount
}: {
  label: string;
  /** Only the percentage, for a place with little room. */
  compact?: boolean;
  className?: string;
} & Amount) {
  const bytes = amount.usage ?? amount.memory;
  const format = amount.memory ? formatMemory : formatBytes;
  const value = bytes ? share(bytes) : (amount.value ?? 0);
  const level =
    !amount.usage || value < 0.85 ? "fine" : value < 0.95 ? "high" : "full";
  return (
    <div className={cn("min-w-0", compact && "text-xs", className)}>
      <div
        className={cn(
          "flex items-baseline justify-between",
          compact
            ? "gap-x-1 whitespace-nowrap max-[22rem]:flex-col"
            : "flex-wrap gap-x-3",
        )}
      >
        <span className="text-muted-foreground">{label}</span>
        <span>
          {bytes && !compact && (
            <>
              {format(bytes.usedBytes)}
              <span className="text-muted-foreground">
                {" "}
                of {format(bytes.totalBytes)}
              </span>{" "}
            </>
          )}
          <span
            className={cn(
              "font-medium",
              level === "high" && "text-warning",
              level === "full" && "text-destructive",
            )}
          >
            {formatPercent(value)}
            {level !== "fine" && " full"}
          </span>
        </span>
      </div>
      <div
        aria-hidden
        className={cn(
          compact ? "mt-1 h-1" : "mt-1.5 h-1.5",
          "overflow-hidden rounded-full bg-foreground/10",
        )}
      >
        <div
          className={cn(
            "h-full origin-left rounded-full transition-transform duration-500",
            level === "fine" && "bg-foreground/55",
            level === "high" && "bg-warning",
            level === "full" && "bg-destructive",
          )}
          style={{ transform: `scaleX(${value})` }}
        />
      </div>
    </div>
  );
}
