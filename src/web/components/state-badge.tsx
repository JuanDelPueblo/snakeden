import { cn } from "cn";
import {
  CheckIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  ContrastIcon,
  CircleStopIcon,
  CloudOffIcon,
  LoaderCircleIcon,
  type LucideIcon,
  SquareIcon,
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

/** What to call a state. On a machine that is offline, nothing has one of its own. */
export function stateWord(
  state: RunState,
  isOffline: boolean,
  isOld: boolean,
): string {
  if (isOffline) return "Offline";
  const { label } = looks[state];
  return isOld && state !== "unknown" ? `Was ${label.toLowerCase()}` : label;
}

const needsAttention = (state: RunState) =>
  state === "partial" || state === "unhealthy";

/**
 * The state of an app, a service or a VM: a shape, a word and, only if it needs attention, a colour.
 * On a machine that is offline, nothing has a state of its own.
 */
export function StateBadge({
  state,
  isOffline = false,
  isOld = false,
  className,
  wordClassName,
}: {
  state: RunState;
  /** Set when its machine is offline. */
  isOffline?: boolean;
  /** Set when nobody knows whether it's still like this. */
  isOld?: boolean;
  className?: string;
  /** Hides the word from sight where only the sign has room. */
  wordClassName?: string;
}) {
  const { icon: Icon, tone } = isOffline
    ? { icon: CloudOffIcon, tone: "" }
    : looks[isOld ? "unknown" : state];
  const isKnown = !isOffline && !isOld;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 whitespace-nowrap",
        isKnown && needsAttention(state)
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
      <span className={wordClassName}>
        {stateWord(state, isOffline, isOld)}
      </span>
    </span>
  );
}

const signs: Record<RunState, LucideIcon | string> = {
  running: CheckIcon,
  starting: LoaderCircleIcon,
  stopped: SquareIcon,
  partial: "!",
  unhealthy: "!",
  unknown: "?",
};

/** The state as a small filled sign on the corner of a picture. The word for it has to stand next to it. */
export function StateMark({
  state,
  isOffline,
  isOld,
  className,
}: {
  state: RunState;
  isOffline: boolean;
  isOld: boolean;
  className?: string;
}) {
  const Sign = isOffline ? CloudOffIcon : signs[isOld ? "unknown" : state];
  const isWarning = !isOffline && !isOld && needsAttention(state);
  return (
    <span
      aria-hidden
      className={cn(
        "grid size-5 place-items-center rounded-full text-[0.8125rem] leading-none font-bold text-background ring-2 ring-(--surface-cutout) forced-colors:border",
        isWarning ? "bg-warning" : "bg-muted-foreground",
        className,
      )}
    >
      {typeof Sign === "string" ? (
        Sign
      ) : (
        <Sign
          className={cn(
            "size-3 stroke-[3]",
            Sign === SquareIcon && "size-2.5 fill-current",
            Sign === LoaderCircleIcon && "animate-spin",
          )}
        />
      )}
    </span>
  );
}
