import { useSyncExternalStore } from "react";
import { formatDate, formatRelative } from "@/web/format.ts";

let now = Date.now();
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;

function tick() {
  now = Date.now();
  for (const listener of listeners) listener();
}

/** One timer serves every time on the page, and it stops when there is none. */
function subscribe(listener: () => void) {
  if (listeners.size === 0) {
    now = Date.now();
    timer = setInterval(tick, 10_000);
    document.addEventListener("visibilitychange", tick);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    clearInterval(timer);
    document.removeEventListener("visibilitychange", tick);
  };
}

/** The time in milliseconds, renewed every 10 seconds. */
export function useNow(): number {
  return useSyncExternalStore(subscribe, () => now);
}

/** "5 min ago" that stays right. The full date is in the tooltip, for whoever has a mouse. */
export function RelativeTime({ at }: { at: string }) {
  const current = useNow();
  const time = Date.parse(at);
  // The clock of the den can be a little ahead of this one.
  const slightlyAhead = time > current && time - current < 15_000;
  return (
    // It changes by itself, which is no reason to interrupt a screen reader.
    <time aria-live="off" dateTime={at} title={formatDate(at)}>
      {formatRelative(slightlyAhead ? current : time, current)}
    </time>
  );
}
