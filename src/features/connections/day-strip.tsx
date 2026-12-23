import { cn } from "cn";
import { formatDuration } from "@/web/format.ts";
import type { Day, HourState } from "./shared.ts";

const looks: Record<HourState, string> = {
  worked: "bg-primary/45",
  failed: "bg-warning",
  // Only an outline, so that nobody takes it for good or bad.
  unknown: "border border-dashed border-input",
};

/** The last 24 hours, one field for each. The sentence below says the same in words. */
export function DayStrip({ day }: { day: Day }) {
  return (
    <div>
      <div aria-hidden className="flex h-7 gap-0.5">
        {day.hours.map((hour, index) => (
          <span key={index} className={cn("grow rounded-sm", looks[hour])} />
        ))}
      </div>
      <p className="mt-1.5 flex justify-between gap-3 text-[0.8125rem] text-muted-foreground">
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
