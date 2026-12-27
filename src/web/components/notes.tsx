import { cn } from "cn";
import { InfoIcon, OctagonAlertIcon, TriangleAlertIcon } from "lucide-react";
import type { ReactNode } from "react";
import type { Level } from "@/core/types.ts";

/** What a list shows when there is nothing in it: a sentence, and the action that fills it. */
export function EmptyState({
  icon,
  title,
  children,
  action,
}: {
  icon?: ReactNode;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="flex flex-col items-center gap-1 px-4 py-10 text-center">
      {icon && (
        <div
          aria-hidden
          className="mb-2 text-muted-foreground [&_svg]:size-7 [&_svg]:stroke-[1.5]"
        >
          {icon}
        </div>
      )}
      <p className="font-medium">{title}</p>
      {children && (
        <p className="max-w-sm text-balance text-muted-foreground">
          {children}
        </p>
      )}
      {action && <div className="mt-3">{action}</div>}
    </div>
  );
}

const levels = {
  info: {
    icon: InfoIcon,
    look: "border border-border/70 bg-card",
    tone: "text-muted-foreground",
  },
  warning: {
    icon: TriangleAlertIcon,
    look: "border border-warning/25 bg-warning-surface",
    tone: "text-warning",
  },
  critical: {
    icon: OctagonAlertIcon,
    look: "border border-destructive/25 bg-destructive-surface",
    tone: "text-destructive",
  },
} satisfies Record<Level, object>;

/** The shape and colour that stand for a level everywhere. The text next to it says what is wrong. */
export function LevelIcon({
  level,
  className,
}: {
  level: Level;
  className?: string;
}) {
  const { icon: Icon, tone } = levels[level];
  return (
    <Icon aria-hidden className={cn("size-4 shrink-0", tone, className)} />
  );
}

/** Something that needs attention, next to what it is about. */
export function ProblemNote({
  level = "warning",
  title,
  children,
  action,
  className,
}: {
  level?: Level;
  title?: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  className?: string;
}) {
  const { look } = levels[level];
  return (
    <div
      className={cn(
        "flex items-start gap-2.5 rounded-xl px-3 py-2.5",
        look,
        className,
      )}
    >
      <LevelIcon level={level} className="mt-0.5" />
      <div className="flex min-w-0 grow flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 [overflow-wrap:anywhere]">
          {title && <p className="font-medium">{title}</p>}
          {children && <div>{children}</div>}
        </div>
        {action}
      </div>
    </div>
  );
}
