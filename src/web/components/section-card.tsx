import { cn } from "cn";
import { type ReactNode, useId } from "react";

type Variant = "plain" | "panel";

// A section is part of the page. Use a panel for an item or action that needs a boundary.
const look = (variant: Variant) =>
  cn(
    "@container min-w-0",
    variant === "panel" &&
      "overflow-clip rounded-2xl border bg-card text-card-foreground",
  );

/** A surface without a heading, for the one list of a page or for an `EmptyState`. */
export function Card({
  className,
  variant = "plain",
  children,
}: {
  className?: string;
  variant?: Variant;
  children: ReactNode;
}) {
  return (
    <div data-surface={variant} className={cn(look(variant), className)}>
      {children}
    </div>
  );
}

/** One group of things on a screen, with its heading. `List` goes in it without padding. */
export function SectionCard({
  title,
  whose,
  description,
  action,
  id,
  padded = true,
  variant = "plain",
  level = 2,
  className,
  children,
}: {
  title: ReactNode;
  /** What tells it from another one with the same title on the page. Only screen readers get it. */
  whose?: string;
  description?: ReactNode;
  /** A state, or a small button or link, next to the heading. */
  action?: ReactNode;
  /** What an address ends with to lead here. */
  id?: string;
  /** Turn this off for a `List`, whose rows reach the edges. */
  padded?: boolean;
  variant?: Variant;
  /** Use 3 when nested inside another section heading. */
  level?: 2 | 3;
  className?: string;
  children: ReactNode;
}) {
  const heading = useId();
  const panel = variant === "panel";
  const Heading = level === 3 ? "h3" : "h2";
  return (
    <section
      id={id}
      data-surface={variant}
      aria-labelledby={heading}
      className={cn(look(variant), !panel && "pb-2", className)}
    >
      <div
        className={cn(
          "flex min-h-10 items-center justify-between gap-3 pointer-coarse:min-h-11",
          panel ? "px-4 pt-3 pb-2" : "border-b border-border/60 pb-2",
        )}
      >
        <div className="min-w-0">
          <Heading
            id={heading}
            className={cn(
              "font-semibold tracking-tight [overflow-wrap:anywhere]",
              level === 3 ? "text-base" : "text-lg",
            )}
          >
            {title}
            {whose && <span className="sr-only"> of {whose}</span>}
          </Heading>
          {description && (
            <div className="mt-1 text-sm text-muted-foreground">
              {description}
            </div>
          )}
        </div>
        {action}
      </div>
      <div className={cn(padded && (panel ? "px-4 pt-1 pb-4" : "pt-3"))}>
        {children}
      </div>
    </section>
  );
}
