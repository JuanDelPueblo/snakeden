import { cn } from "cn";
import { ArrowUpRightIcon, ChevronRightIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "wouter";

export function List({
  label,
  children,
}: {
  /** What the list holds, for screen readers. Leave it out when a heading says it. */
  label?: string;
  children: ReactNode;
}) {
  return (
    <ul aria-label={label} className="divide-y divide-border/70">
      {children}
    </ul>
  );
}

/** When something in a row happened. */
export function RowTime({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  return (
    <span
      className={cn(
        "shrink-0 text-[0.8125rem] leading-5 text-muted-foreground",
        className,
      )}
    >
      {children}
    </span>
  );
}

/**
 * One thing in a `List`. With `href` the whole row is a link, and buttons in `actions` still work on
 * their own. An address outside the app opens in a new tab.
 */
export function ListRow({
  id,
  href,
  icon,
  title,
  detail,
  trailing,
  actions,
}: {
  id?: string;
  href?: string;
  icon?: ReactNode;
  title: ReactNode;
  /** A quieter second line. */
  detail?: ReactNode;
  /** Facts at the end of the row, such as a `StateBadge`. */
  trailing?: ReactNode;
  /** Buttons at the end of the row. */
  actions?: ReactNode;
}) {
  const leavesApp = href !== undefined && !href.startsWith("/");
  const linkLook =
    "outline-none after:absolute after:-inset-x-2 after:inset-y-0 in-data-[surface=panel]:after:inset-x-0 focus-visible:after:rounded-lg in-data-[surface=panel]:focus-visible:after:rounded-none focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset";
  return (
    <li
      id={id}
      className={cn(
        "relative flex min-h-14 items-center gap-3 px-0 py-2.5 in-data-[surface=panel]:px-4",
        href &&
          "isolate before:pointer-events-none before:absolute before:-inset-x-2 before:inset-y-0 before:-z-10 before:rounded-lg before:transition-colors hover:before:bg-hover active:before:bg-active in-data-[surface=panel]:before:inset-x-0 in-data-[surface=panel]:before:rounded-none",
      )}
    >
      {icon}
      <div className="flex min-w-0 grow flex-wrap items-center gap-x-4 gap-y-0.5">
        <div className="min-w-0 grow basis-36">
          <div className="font-medium [overflow-wrap:anywhere]">
            {href === undefined ? (
              title
            ) : leavesApp ? (
              <a
                href={href}
                target="_blank"
                rel="noreferrer"
                className={linkLook}
              >
                {title}
                <span className="sr-only"> (opens in a new tab)</span>
              </a>
            ) : (
              // A place on the same page is no step to go back from.
              <Link
                href={href}
                replace={href.startsWith(`${location.pathname}#`)}
                className={linkLook}
              >
                {title}
              </Link>
            )}
          </div>
          {detail && (
            <div className="text-muted-foreground [overflow-wrap:anywhere]">
              {detail}
            </div>
          )}
        </div>
        {trailing}
      </div>
      {actions && (
        <div className="relative z-10 flex shrink-0 items-center gap-1">
          {actions}
        </div>
      )}
      {href &&
        (leavesApp ? (
          <ArrowUpRightIcon
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground"
          />
        ) : (
          <ChevronRightIcon
            aria-hidden
            className={cn(
              "size-4 shrink-0 text-muted-foreground",
              // The narrowest phones need the room for the name.
              actions && "max-[25rem]:hidden",
            )}
          />
        ))}
    </li>
  );
}
