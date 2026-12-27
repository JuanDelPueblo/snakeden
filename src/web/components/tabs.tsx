import { cn } from "cn";
import type { ReactNode } from "react";
import { Link } from "wouter";

/** The parts of a page that has several, each with an address of its own. */
export function Tabs({
  label,
  className,
  children,
}: {
  label: string;
  className?: string;
  /** `Tab` entries. */
  children: ReactNode;
}) {
  return (
    <nav aria-label={label} className={cn("flex gap-5 border-b", className)}>
      {children}
    </nav>
  );
}

export function Tab({
  href,
  current,
  children,
}: {
  href: string;
  current: boolean;
  children: ReactNode;
}) {
  return (
    <Link
      href={href}
      data-page-tab=""
      onClick={(event) => {
        if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey)
          return;
        // Some touch browsers don't focus links. Give keyboard users the same starting point.
        event.currentTarget.focus({ preventScroll: true });
      }}
      aria-current={current ? "page" : undefined}
      className={cn(
        "-mb-px flex h-12 items-center gap-1.5 border-b-2 text-base font-semibold whitespace-nowrap transition-colors",
        current
          ? "border-primary"
          : "border-transparent text-muted-foreground hover:text-foreground",
      )}
    >
      {children}
    </Link>
  );
}

/** Pill counter inside a `Tab`, matching navigation and header badges. */
export function TabCount({
  tone = "default",
  children,
  className,
}: {
  tone?: "default" | "primary" | "warning" | "critical";
  children: ReactNode;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "inline-grid h-[1.125rem] min-w-[1.125rem] shrink-0 place-items-center rounded-full px-1.5 text-badge leading-none font-semibold tabular-nums",
        tone === "default" && "bg-muted text-muted-foreground",
        tone === "primary" && "bg-primary text-primary-foreground",
        tone === "warning" && "bg-warning text-background",
        tone === "critical" && "bg-destructive text-background",
        className,
      )}
    >
      {children}
    </span>
  );
}
