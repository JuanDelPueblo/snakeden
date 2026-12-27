import { cn } from "cn";
import { EllipsisIcon, MenuIcon } from "lucide-react";
import { type ReactNode, useState, useSyncExternalStore } from "react";
import { Link, useLocation } from "wouter";
import { Mark } from "@/web/components/mark.tsx";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/web/components/ui/sheet.tsx";
import { useDen } from "@/web/live.ts";
import { useCloseOnBack } from "@/web/navigation.ts";
import { type FoundProblem, useProblems } from "@/web/problems.ts";
import { recall, remember } from "@/web/storage.ts";
import {
  isCurrent,
  phoneSections,
  type Section,
  settingsSection,
  visibleSections,
} from "@/web/routes.tsx";

const compact = matchMedia("(width < 64rem)");

function watchWidth(notify: () => void) {
  compact.addEventListener("change", notify);
  return () => compact.removeEventListener("change", notify);
}

export function Sidebar() {
  const sections = visibleSections(useDen("machines"));
  const problems = useProblems();
  const small = useSyncExternalStore(watchWidth, () => compact.matches);
  // Expanding the menu on a tablet shouldn't collapse it on a desktop or vice versa.
  const [desktop, setDesktop] = useState(() => recall("sidebar") === "narrow");
  const [tablet, setTablet] = useState(
    () => recall("sidebar-tablet") !== "wide",
  );
  const narrow = small ? tablet : desktop;

  function toggle() {
    remember(small ? "sidebar-tablet" : "sidebar", narrow ? "wide" : "narrow");
    if (small) setTablet(!narrow);
    else setDesktop(!narrow);
  }

  return (
    <aside
      className={cn(
        "sticky top-(--top-chrome) z-40 hidden h-[calc(100dvh-var(--top-chrome))] shrink-0 flex-col border-r border-border/60 px-3 pb-3 sidebar:flex",
        narrow ? "w-[3.75rem] pointer-coarse:w-[4.25rem]" : "w-56",
      )}
    >
      <div className="mb-1 flex h-14 shrink-0 items-center gap-1">
        <button
          type="button"
          onClick={toggle}
          aria-label={narrow ? "Show menu" : "Hide menu"}
          aria-expanded={!narrow}
          className="grid size-9 shrink-0 place-items-center rounded-lg text-muted-foreground transition-colors pointer-coarse:size-11 hover:bg-hover hover:text-foreground"
        >
          <MenuIcon aria-hidden className="size-4" />
        </button>
        {!narrow && (
          <Link
            href="/"
            aria-label="SnakeDen, go to Home"
            className="flex h-9 min-w-0 items-center overflow-hidden rounded-lg text-base font-semibold tracking-tight whitespace-nowrap pointer-coarse:h-11"
          >
            <span className="flex items-center gap-2 px-1.5">
              <Mark className="size-6 shrink-0 text-primary" />
              SnakeDen
            </span>
          </Link>
        )}
      </div>
      <nav aria-label="Main" className="flex grow flex-col gap-1">
        {sections.map((section) => (
          <SidebarLink
            key={section.href}
            section={section}
            narrow={narrow}
            problems={problems}
          />
        ))}
        <div className="grow" />
        <SidebarLink section={settingsSection} narrow={narrow} />
      </nav>
    </aside>
  );
}

function SidebarLink({
  section,
  narrow,
  problems,
}: {
  section: Section;
  problems?: FoundProblem[];
  narrow: boolean;
}) {
  const [path] = useLocation();
  const current = isCurrent(section, path);
  const { href, label, icon: Icon } = section;
  return (
    <Link
      href={
        href === "/activity" && problems?.length ? "/activity/problems" : href
      }
      aria-current={current ? "page" : undefined}
      className={cn(
        "group relative flex h-9 w-full items-center gap-3 rounded-lg font-medium transition-colors pointer-coarse:h-11",
        narrow ? "justify-center px-0" : "overflow-hidden px-2.5",
        current
          ? "bg-accent text-accent-foreground"
          : "text-muted-foreground hover:bg-hover hover:text-foreground",
      )}
    >
      <Icon aria-hidden className="size-4 shrink-0" />
      <Label narrow={narrow}>{label}</Label>
      {href === "/activity" && problems && (
        <AttentionCount
          found={problems}
          className={
            narrow
              ? "absolute -top-0.5 -right-0.5 ring-2 ring-background"
              : "ml-auto"
          }
        />
      )}
    </Link>
  );
}

/** Next to the icon, or in a narrow sidebar as a label that shows on hover and focus. */
function Label({ narrow, children }: { narrow: boolean; children: ReactNode }) {
  if (!narrow)
    return (
      <span className="min-w-0 truncate whitespace-nowrap">{children}</span>
    );
  return (
    <span className="pointer-events-none absolute left-full z-50 ml-3 rounded-md bg-foreground px-2.5 py-1 text-xs whitespace-nowrap text-background opacity-0 shadow-md transition-opacity duration-150 group-hover:opacity-100 group-focus-visible:opacity-100">
      {children}
    </span>
  );
}

/** Activity counts current problems. The header shows unread messages separately. */
function AttentionCount({
  className,
  found,
}: {
  className?: string;
  found: FoundProblem[];
}) {
  if (found.length === 0) return null;
  const critical = found.some(({ level }) => level === "critical");
  return (
    <span
      className={cn(
        "grid h-[1.125rem] min-w-[1.125rem] place-items-center rounded-full px-1 text-[0.6875rem] leading-none font-semibold text-background",
        critical ? "bg-destructive" : "bg-warning",
        className,
      )}
    >
      {found.length}
      <span className="sr-only">
        {" "}
        {found.length === 1 ? "needs" : "need"} attention
      </span>
    </span>
  );
}

export function BottomBar() {
  const [path] = useLocation();
  const [moreOpen, setMoreOpen] = useState(false);
  useCloseOnBack(moreOpen, () => setMoreOpen(false));
  const problems = useProblems();
  const visible = visibleSections(useDen("machines"));
  const sections = visible.filter(({ href }) => phoneSections.includes(href));
  const more = [
    ...visible.filter(({ href }) => !phoneSections.includes(href)),
    settingsSection,
  ];
  const moreCurrent = more.some((section) => isCurrent(section, path));
  const itemLook =
    "relative flex grow basis-0 flex-col items-center justify-center gap-0.5 rounded-lg text-xs font-medium short-landscape:flex-row short-landscape:gap-1.5";

  return (
    <>
      <nav
        aria-label="Main"
        className="fixed inset-x-0 bottom-0 z-40 flex h-(--bottom-bar) border-t bg-card px-1 pb-[env(safe-area-inset-bottom)] sidebar:hidden"
      >
        {sections.map((section) => {
          const current = isCurrent(section, path);
          return (
            <Link
              key={section.href}
              href={
                section.href === "/activity" && problems.length
                  ? "/activity/problems"
                  : section.href
              }
              aria-current={current ? "page" : undefined}
              className={cn(
                itemLook,
                current
                  ? "text-foreground short-landscape:bg-accent short-landscape:text-accent-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
            >
              <span
                className={cn(
                  "grid place-items-center rounded-full px-3 py-0.5 transition-colors short-landscape:p-0",
                  current &&
                    "bg-accent text-accent-foreground short-landscape:bg-transparent",
                )}
              >
                <section.icon aria-hidden className="size-5" />
              </span>
              {section.label}
              {section.href === "/activity" && (
                <AttentionCount
                  found={problems}
                  className="absolute top-1 left-1/2 ml-1.5 ring-2 ring-card short-landscape:static short-landscape:ml-0 short-landscape:ring-0"
                />
              )}
            </Link>
          );
        })}
        <button
          type="button"
          aria-haspopup="dialog"
          aria-expanded={moreOpen}
          onClick={() => setMoreOpen(true)}
          className={cn(
            itemLook,
            moreCurrent
              ? "text-foreground short-landscape:bg-accent short-landscape:text-accent-foreground"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          <span
            className={cn(
              "grid place-items-center rounded-full px-3 py-0.5 transition-colors short-landscape:p-0",
              moreCurrent &&
                "bg-accent text-accent-foreground short-landscape:bg-transparent",
            )}
          >
            <EllipsisIcon aria-hidden className="size-5" />
          </span>
          More
        </button>
      </nav>
      <Sheet open={moreOpen} onOpenChange={setMoreOpen}>
        <SheetContent
          side="bottom"
          className="max-h-dvh gap-0 overflow-y-auto overscroll-contain rounded-t-2xl pb-[max(0.75rem,env(safe-area-inset-bottom))] sidebar:hidden"
        >
          <SheetHeader className="pb-2">
            <SheetTitle className="text-lg font-semibold">More</SheetTitle>
          </SheetHeader>
          <nav aria-label="More" className="flex shrink-0 flex-col px-2">
            {more.map((section) => (
              <Link
                key={section.href}
                href={section.href}
                onClick={() => setMoreOpen(false)}
                aria-current={isCurrent(section, path) ? "page" : undefined}
                className="flex h-12 items-center gap-3 rounded-lg px-2 text-base aria-[current]:bg-accent aria-[current]:text-accent-foreground"
              >
                <section.icon aria-hidden className="size-5" />
                {section.label}
              </Link>
            ))}
          </nav>
        </SheetContent>
      </Sheet>
    </>
  );
}
