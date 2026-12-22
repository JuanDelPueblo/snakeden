import { cn } from "cn";
import {
  CircleCheckIcon,
  CircleDashedIcon,
  ContrastIcon,
  CircleStopIcon,
  CloudOffIcon,
  LoaderCircleIcon,
  TriangleAlertIcon,
} from "lucide-react";
import type { RunState } from "@/core/types.ts";

const looks = {
  running: { label: "Running", icon: CircleCheckIcon, tone: "text-primary" },
  starting: { label: "Starting", icon: LoaderCircleIcon, tone: "" },
  stopped: { label: "Stopped", icon: CircleStopIcon, tone: "" },
  partial: {
    label: "Partly running",
    icon: ContrastIcon,
    tone: "text-warning",
  },
  unhealthy: {
    label: "Unhealthy",
    icon: TriangleAlertIcon,
    tone: "text-warning",
  },
  unknown: { label: "Unknown", icon: CircleDashedIcon, tone: "" },
} satisfies Record<RunState, object>;

/**
 * The state of an app, a service or a VM: a shape, a word and, only if it needs attention, a colour.
 * On a machine that is offline, nothing has a state of its own.
 */
export function StateBadge({
  state,
  isOffline = false,
  isOld = false,
  iconOnly = false,
  className,
}: {
  state: RunState;
  /** Set when its machine is offline. */
  isOffline?: boolean;
  /** Set when nobody knows whether it's still like this. */
  isOld?: boolean;
  /** Leaves the word to screen readers, where there is only room for the shape. */
  iconOnly?: boolean;
  className?: string;
}) {
  const { icon: Icon, tone } = isOffline
    ? { icon: CloudOffIcon, tone: "" }
    : looks[isOld ? "unknown" : state];
  const usual = looks[state].label;
  const word = isOffline
    ? "Offline"
    : isOld && state !== "unknown"
      ? `Was ${usual.toLowerCase()}`
      : usual;
  const isKnown = !isOffline && !isOld;
  const needsAttention =
    isKnown && (state === "partial" || state === "unhealthy");
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 whitespace-nowrap",
        needsAttention
          ? "rounded-full bg-warning-surface px-2 py-0.5 font-medium text-warning"
          : "text-muted-foreground",
        className,
      )}
    >
      <Icon
        aria-hidden
        className={cn(
          "size-4 shrink-0",
          tone,
          state === "starting" && isKnown && "animate-spin",
        )}
      />
      <span className={iconOnly ? "sr-only" : undefined}>{word}</span>
    </span>
  );
}
