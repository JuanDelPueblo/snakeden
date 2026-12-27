import { formatPercent } from "@/web/format.ts";

/**
 * How something was in the last hour, up to now. `past` has one share from 0 to 1 for each minute, oldest
 * first, and null where nobody knows. Without a past it has only the value of now, and as much room.
 */
export function UsageChart({
  past,
  highest,
  now,
}: {
  past: (number | null)[];
  /** The highest moment, which can be over in less than a minute. */
  highest: number;
  /** Undefined while it's on its way. */
  now: number | undefined;
}) {
  const known = [...past, now ?? null].filter((one) => one !== null);
  const minutes = past.length;
  const x = (at: number) => (at / Math.max(1, minutes)) * 100;
  const y = (value: number) => 100 - value * 100;
  const lines = connected([...past, now ?? null]);
  const [least, most] = [Math.min(...known), Math.max(highest, now ?? 0)];
  const span =
    minutes >= 60
      ? "hour"
      : `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  // Short enough to stay in one line next to the others, or the page would move.
  const since =
    minutes >= 60
      ? "1 hour ago"
      : minutes === 0
        ? "Less than 1 min ago"
        : `${minutes} min ago`;
  return (
    <div className="mt-2">
      {known.length > 1 && (
        <p className="sr-only">
          {`In the last ${span}: between ${formatPercent(least)} and ${formatPercent(most)}`}
        </p>
      )}
      <div
        aria-hidden
        className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 text-muted-foreground"
      >
        <div className="relative mr-1 h-24">
          <svg
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
            className="absolute inset-0 size-full overflow-visible"
          >
            {[0, 50, 100].map((at) => (
              <line
                key={at}
                {...{ x1: 0, x2: 100, y1: at, y2: at }}
                className="stroke-border"
                vectorEffect="non-scaling-stroke"
              />
            ))}
            {lines.map(({ start, values }) => {
              const points = values.map(
                (value, i) => `${x(start + i)},${y(value)}`,
              );
              const end = start + values.length - 1;
              return (
                <g key={start}>
                  <polygon
                    points={`${x(start)},100 ${points.join(" ")} ${x(end)},100`}
                    className="fill-chart opacity-12"
                  />
                  <polyline
                    // A single minute between two gaps would be a line without a length.
                    points={(points.length > 1
                      ? points
                      : [points[0], points[0]]
                    ).join(" ")}
                    fill="none"
                    className="stroke-chart forced-colors:stroke-[CanvasText]"
                    strokeWidth="2"
                    strokeLinejoin="round"
                    strokeLinecap="round"
                    vectorEffect="non-scaling-stroke"
                  />
                </g>
              );
            })}
          </svg>
          {now !== undefined && (
            <span
              className="absolute -right-1 size-2 -translate-y-1/2 rounded-full bg-chart ring-2 ring-(--surface-cutout) forced-colors:bg-[CanvasText]"
              style={{ top: `${y(now)}%` }}
            />
          )}
        </div>
        <span className="relative h-24 w-8 text-right text-xs leading-none">
          <span className="absolute top-0 right-0 -translate-y-1/2">100%</span>
          <span className="absolute top-1/2 right-0 -translate-y-1/2">50%</span>
          <span className="absolute right-0 bottom-0 translate-y-1/2">0%</span>
        </span>
        <p className="col-span-2 mt-1.5 flex justify-between gap-x-2 whitespace-nowrap text-compact">
          <span>{since}</span>
          {minutes > 0 && <span>Highest {formatPercent(most)}</span>}
          <span>Now</span>
        </p>
      </div>
    </div>
  );
}

/** The stretches without a gap, with the place of their first value. */
export function connected(
  values: (number | null)[],
): { start: number; values: number[] }[] {
  const found: { start: number; values: number[] }[] = [];
  let isOpen = false;
  for (const [i, value] of values.entries()) {
    if (value === null) isOpen = false;
    else if (isOpen) found.at(-1)!.values.push(value);
    else {
      found.push({ start: i, values: [value] });
      isOpen = true;
    }
  }
  return found;
}
