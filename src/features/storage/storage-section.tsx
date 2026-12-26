import { cn } from "cn";
import { type ReactNode, useId } from "react";

const headings = { 3: "h3", 4: "h4" } as const;

/**
 * A flat section inside a machine group, or one pool in it. The page has the machine heading, so
 * these use a heading level below it instead of another top-level `SectionCard`.
 */
export function StorageSection({
  id,
  title,
  whose,
  description,
  action,
  level = 3,
  padded = true,
  className,
  children,
}: {
  id?: string;
  title: string;
  /** The machine, when there are several, so that screen readers tell the sections apart. */
  whose?: string;
  description?: ReactNode;
  action?: ReactNode;
  level?: 3 | 4;
  /** Turn this off for a `List`, whose rows reach the edges. */
  padded?: boolean;
  className?: string;
  children: ReactNode;
}) {
  const heading = useId();
  const Heading = headings[level];
  return (
    <section
      id={id}
      aria-labelledby={heading}
      className={cn("@container min-w-0", className)}
    >
      <div className="flex min-h-10 items-center justify-between gap-3 pb-2">
        <div className="min-w-0">
          <Heading
            id={heading}
            className={cn(
              "font-semibold tracking-tight [overflow-wrap:anywhere]",
              level === 3 ? "text-lg" : "text-base",
            )}
          >
            {title}
            {whose && <span className="sr-only"> of {whose}</span>}
          </Heading>
          {description && (
            <div className="text-sm text-muted-foreground">{description}</div>
          )}
        </div>
        {action}
      </div>
      <div className={cn(padded && "pb-4")}>{children}</div>
    </section>
  );
}
