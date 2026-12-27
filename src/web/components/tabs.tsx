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
    <nav
      aria-label={label}
      className={cn(
        "no-scrollbar flex gap-4 overflow-x-auto border-b border-border/60 max-[24rem]:gap-3 sm:gap-5",
        className,
      )}
    >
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
        "-mb-px flex h-12 shrink-0 items-center gap-1.5 border-b-2 text-[0.9375rem] font-medium whitespace-nowrap transition-colors max-[24rem]:gap-1 max-[24rem]:text-sm",
        current
          ? "border-primary font-semibold text-foreground"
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
        "inline-grid h-[1.125rem] min-w-[1.125rem] shrink-0 place-items-center rounded-full px-1.5 text-[0.6875rem] leading-none font-semibold max-[24rem]:px-1",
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
