import { cn } from "cn";
import { formatDuration } from "@/web/format.ts";
import type { Day, HourState } from "./shared.ts";

const looks: Record<HourState, string> = {
  worked: "bg-primary/45",
  failed: "bg-warning",
  // Only an outline, so that nobody takes it for good or bad.
  unknown: "border border-dashed border-input",
};

/** The last 24 hours as ticks. The sentence below says the same in words. */
export function DayStrip({ day, slices }: { day: Day; slices?: HourState[] }) {
  const items = slices ?? day.hours;
  const isDense = items.length > 24;
  return (
    <div>
      <div
        aria-hidden
        className={cn("flex h-7", isDense ? "gap-px" : "gap-0.5")}
      >
        {items.map((state, index) => (
          <span
            key={index}
            className={cn(
              "grow",
              isDense ? "rounded-[2px]" : "rounded-sm",
              looks[state],
            )}
          />
        ))}
      </div>
      <p className="mt-1.5 flex justify-between gap-3 text-compact text-muted-foreground">
        <span aria-hidden className="shrink-0">
          24 hours ago
        </span>
        <span className="text-center text-balance">{wordsFor(day)}</span>
        <span aria-hidden>Now</span>
      </p>
    </div>
  );
}

const minute = 60_000;

export function wordsFor({ failedMs, unknownMs }: Day): string {
  const parts = [
    ...(failedMs > 0 ? [`Failed for ${lengthOf(failedMs)}`] : []),
    // After every start, a den needs a moment to know anything.
    ...(unknownMs > 2 * minute ? [`no record for ${lengthOf(unknownMs)}`] : []),
  ];
  if (parts.length === 0) return "Worked all the time";
  return parts.join(", ").replace(/^n/, "N");
}

const lengthOf = (ms: number) => formatDuration(Math.max(ms, minute), 1);
