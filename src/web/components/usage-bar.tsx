import { cn } from "cn";
import type { Level, Usage } from "@/core/types.ts";
import {
  formatBytes,
  formatMemory,
  formatPercent,
  share,
} from "@/web/format.ts";

type Amount =
  /**
   * Space on a disk. Only this turns amber and red, because only space runs out for good. `level` decides
   * the colour where something else knows whether it's too full. Null means that it isn't.
   */
  | { usage: Usage; level?: Level | null; memory?: never; value?: never }
  | { memory: Usage; usage?: never; value?: never }
  /** From 0 to 1, for a plain share such as the processor. */
  | { value: number; usage?: never; memory?: never };

/** How much of something is in use, always with the numbers next to the bar. */
export function UsageBar({
  label,
  className,
  ...amount
}: {
  label: string;
  className?: string;
} & Amount) {
  const bytes = amount.usage ?? amount.memory;
  const format = amount.memory ? formatMemory : formatBytes;
  const value = bytes ? share(bytes) : (amount.value ?? 0);
  const level = !amount.usage
    ? "fine"
    : amount.level === undefined
      ? value < 0.85
        ? "fine"
        : value < 0.95
          ? "high"
          : "full"
      : amount.level === "critical"
        ? "full"
        : amount.level
          ? "high"
          : "fine";
  return (
    <div className={cn("min-w-0", className)}>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className="text-muted-foreground">{label}</span>
        <span>
          {bytes && (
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
        className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-foreground/10 forced-colors:h-2 forced-colors:border"
      >
        <div
          className={cn(
            "h-full origin-left rounded-full transition-transform duration-500 forced-colors:bg-[CanvasText]!",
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
