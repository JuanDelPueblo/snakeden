import { cn } from "cn";
import { type ReactNode, useId } from "react";

const look =
  "@container min-w-0 overflow-clip rounded-2xl border bg-card text-card-foreground";

/** A surface without a heading, for the one list of a page or for an `EmptyState`. */
export function Card({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return <div className={cn(look, className)}>{children}</div>;
}

/** One group of things on a screen, with its heading. `List` goes in it without padding. */
export function SectionCard({
  title,
  whose,
  description,
  action,
  id,
  padded = true,
  className,
  children,
}: {
  title: string;
  /** What tells it from another one with the same title on the page. Only screen readers get it. */
  whose?: string;
  description?: ReactNode;
  /** A state, or a small button or link, next to the heading. */
  action?: ReactNode;
  /** What an address ends with to lead here. */
  id?: string;
  /** Turn this off for a `List`, whose rows reach the edges. */
  padded?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const heading = useId();
  return (
    <section
      id={id}
      aria-labelledby={heading}
      className={cn(look, "scroll-mt-20", className)}
    >
      <div className="flex min-h-12 items-center justify-between gap-3 px-4 pt-3 pb-2">
        <div className="min-w-0">
          <h2
            id={heading}
            className="text-base font-semibold [overflow-wrap:anywhere]"
          >
            {title}
            {whose && <span className="sr-only"> of {whose}</span>}
          </h2>
          {description && (
            <div className="text-muted-foreground">{description}</div>
          )}
        </div>
        {action}
      </div>
      <div className={cn(padded && "px-4 pt-1 pb-4")}>{children}</div>
    </section>
  );
}
