import { cn } from "cn";
import { OctagonXIcon, TriangleAlertIcon } from "lucide-react";
import { Fragment, memo } from "react";
import { isGap, type Line } from "./log-buffer.ts";
import type { LogLevel } from "./log-text.ts";
import { Marked } from "./marked.tsx";

const rowHeight = 20;

const looks = {
  error: {
    name: "Error",
    icon: OctagonXIcon,
    row: "border-destructive bg-destructive-surface/80",
    tone: "text-destructive",
  },
  warning: {
    name: "Warning",
    icon: TriangleAlertIcon,
    row: "border-warning bg-warning-surface/60",
    tone: "text-warning",
  },
} satisfies Record<LogLevel, object>;

/**
 * Up to a hundred lines. The browser skips the ones that are out of sight, which keeps thousands of
 * them cheap, and Ctrl+F and a screen reader still find them all.
 */
export const LogChunk = memo(function LogChunk({
  lines,
  previousDay,
  labels,
  pattern,
  currentKey,
  columns,
}: {
  lines: readonly Line[];
  /** The day of the line before the first one. */
  previousDay: string;
  /** What to call each service. Without it, lines don't say where they come from. */
  labels?: Map<string, string>;
  pattern?: RegExp;
  /** The line that the search has arrived at, if it is one of these. */
  currentKey?: number;
  /** How many characters fit next to each other, or undefined when lines don't wrap. */
  columns?: number;
}) {
  let day = previousDay;
  const rows = columns
    ? lines.reduce((sum, { text }) => sum + Math.ceil(text.length / columns), 0)
    : lines.length;
  return (
    <div
      className="[content-visibility:auto]"
      // The real height takes the place of this guess once the browser has seen it.
      style={{ containIntrinsicBlockSize: `auto ${rows * rowHeight}px` }}
    >
      {lines.map((line) => {
        const isNewDay = line.day !== "" && line.day !== day;
        const showsDay =
          isNewDay && (day !== "" || line.day !== new Date().toDateString());
        if (isNewDay) day = line.day;
        return (
          <Fragment key={line.key}>
            {showsDay && <Note>{dayFormat.format(new Date(line.at!))}</Note>}
            {isGap(line) ? (
              <Note>{line.text}</Note>
            ) : (
              <Row
                line={line}
                label={labels && (labels.get(line.service) ?? line.service)}
                // A line without a match doesn't have to be drawn again.
                pattern={
                  pattern && line.text.search(pattern) !== -1
                    ? pattern
                    : undefined
                }
                isCurrent={line.key === currentKey}
              />
            )}
          </Fragment>
        );
      })}
    </div>
  );
});

const dayFormat = new Intl.DateTimeFormat("en-GB", {
  weekday: "long",
  day: "numeric",
  month: "long",
});

function Note({ children }: { children: string }) {
  return (
    <p className="sticky left-0 w-fit px-4 py-2 font-sans font-medium text-muted-foreground">
      {children}
    </p>
  );
}

const Row = memo(function Row({
  line: { key, at, time, text, level },
  label,
  pattern,
  isCurrent,
}: {
  line: Line;
  label?: string;
  pattern?: RegExp;
  isCurrent: boolean;
}) {
  const look = level && looks[level];
  return (
    <div
      data-key={key}
      data-level={level}
      data-current={isCurrent || undefined}
      className={cn(
        "group border-l-2 border-transparent pr-4 pl-3.5 data-current:inset-ring-1 data-current:inset-ring-ring @lg:flex",
        look?.row,
      )}
    >
      <span className="text-muted-foreground @lg:inline-block @lg:w-(--log-meta) @lg:shrink-0">
        {time && <time dateTime={at}>{time}</time>}
        {label !== undefined && (
          <span className="ml-[1ch] inline-block max-w-[14ch] truncate align-bottom">
            {label}
          </span>
        )}{" "}
      </span>
      <span className="whitespace-pre [unicode-bidi:isolate] [tab-size:4] group-data-wrap/log:[overflow-wrap:anywhere] group-data-wrap/log:whitespace-pre-wrap @lg:min-w-0">
        {look && (
          <look.icon
            role="img"
            aria-label={look.name}
            aria-hidden={undefined}
            className={cn("mr-[1ch] mb-0.5 inline size-3.5", look.tone)}
          />
        )}
        <Marked text={text} pattern={pattern} />
      </span>
    </div>
  );
});
