import { cn } from "cn";
import { ArrowLeftIcon } from "lucide-react";
import { type ReactNode, useEffect, useRef } from "react";
import { Link, useLocation } from "wouter";
import { goBackTo, takeNavigation } from "@/web/navigation.ts";

/**
 * The top of every screen, exactly one per screen. It names the browser tab, and after a navigation
 * it takes the focus, so that a screen reader says where the person is.
 */
export function PageHeader({
  title,
  headline,
  icon,
  description,
  actions,
  corner,
  back,
}: {
  title: string;
  /** Shown in place of the title, which only screen readers get then. */
  headline?: ReactNode;
  icon?: ReactNode;
  description?: ReactNode;
  /** Buttons for the whole page. */
  actions?: ReactNode;
  /** One small button that stays next to the title, also on a phone. */
  corner?: ReactNode;
  /** The page above this one. */
  back?: { href: string; label: string };
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const [path] = useLocation();

  useEffect(() => {
    document.title = title === "SnakeDen" ? title : `${title} · SnakeDen`;
  }, [title]);
  useEffect(() => {
    if (!takeNavigation()) return;
    // A tab changes the list below it. Moving focus to the page title would lose the selection.
    if (document.activeElement?.matches('[data-page-tab][aria-current="page"]'))
      return;
    heading.current?.focus({ preventScroll: true });
  }, [path]);

  return (
    <header className="mb-5 flex flex-col gap-1">
      {back && (
        <Link
          href={back.href}
          onClick={(event) => {
            const wantsNewTab =
              event.ctrlKey || event.metaKey || event.shiftKey;
            if (!wantsNewTab && goBackTo(back.href)) event.preventDefault();
          }}
          className="-ml-1 inline-flex min-h-8 pointer-coarse:min-h-11 items-center gap-1 self-start rounded-md px-1 text-muted-foreground hover:text-foreground"
        >
          <ArrowLeftIcon className="size-4" aria-hidden />
          {back.label}
        </Link>
      )}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-3">
        <div className="flex min-w-0 grow basis-60 items-center gap-3">
          {icon}
          <div className="min-w-0">
            <h1
              ref={heading}
              tabIndex={-1}
              className={
                headline
                  ? "sr-only"
                  : "text-[1.75rem] leading-tight font-semibold tracking-tight [overflow-wrap:anywhere] text-balance outline-none md:text-3xl"
              }
            >
              {title}
            </h1>
            {headline}
            {description && (
              <div className="text-muted-foreground">{description}</div>
            )}
          </div>
          {corner && <div className="ml-auto shrink-0">{corner}</div>}
        </div>
        {actions && (
          <div
            className={cn(
              "flex flex-wrap items-center gap-2",
              // Rows of two on a phone. With an odd number, the first one has a row of its own.
              "max-sm:grid max-sm:w-full max-sm:grid-cols-2 max-sm:[&>:first-child:nth-last-child(odd)]:col-span-2",
            )}
          >
            {actions}
          </div>
        )}
      </div>
    </header>
  );
}
