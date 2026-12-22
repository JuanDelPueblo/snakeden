import { cn } from "cn";
import { type ReactNode, useId } from "react";

/** One group of things on a screen, with its heading. `List` goes in it without padding. */
export function SectionCard({
  title,
  description,
  action,
  padded = true,
  className,
  children,
}: {
  title: string;
  description?: ReactNode;
  /** A small button or link next to the heading. */
  action?: ReactNode;
  /** Turn this off for a `List`, whose rows reach the edges. */
  padded?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section
      aria-labelledby={id}
      className={cn(
        "min-w-0 rounded-2xl border bg-card text-card-foreground",
        className,
      )}
    >
      <div className="flex min-h-12 items-center justify-between gap-3 px-4 pt-3 pb-2">
        <div className="min-w-0">
          <h2 id={id} className="text-base font-semibold">
            {title}
          </h2>
          {description && (
            <p className="text-muted-foreground">{description}</p>
          )}
        </div>
        {action}
      </div>
      <div className={padded ? "px-4 pt-1 pb-4" : "pb-1.5"}>{children}</div>
    </section>
  );
}
