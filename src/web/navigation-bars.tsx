import { cn } from "cn";
import { EllipsisIcon, MenuIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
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
import { useProblems } from "@/web/problems.ts";
import { recall, remember } from "@/web/storage.ts";
import {
  isCurrent,
  phoneSections,
  type Section,
  settingsSection,
  visibleSections,
} from "@/web/routes.tsx";

const storageKey = "sidebar";

export function Sidebar() {
  const sections = visibleSections(useDen("machines"));
  const [narrow, setNarrow] = useState(() => recall(storageKey) === "narrow");

  function toggle() {
    remember(storageKey, narrow ? "wide" : "narrow");
    setNarrow(!narrow);
  }

  return (
    <aside
      className={cn(
        "sticky top-0 z-40 hidden h-dvh shrink-0 flex-col gap-1 border-r p-3 transition-[width] duration-200 md:flex",
        narrow ? "w-[3.75rem]" : "w-56",
      )}
    >
      <div className="mb-3 flex items-center gap-1">
        <button
          type="button"
          onClick={toggle}
          aria-label={narrow ? "Show menu" : "Hide menu"}
          aria-expanded={!narrow}
          className="grid size-9 shrink-0 place-items-center rounded-lg text-muted-foreground transition-colors pointer-coarse:h-11 hover:bg-foreground/5 hover:text-foreground"
        >
          <MenuIcon aria-hidden className="size-4" />
        </button>
        {!narrow && (
          <Link
            href="/"
            aria-label="SnakeDen, go to Home"
            className="flex h-9 min-w-0 items-center gap-2 rounded-lg px-1.5 text-base font-semibold tracking-tight pointer-coarse:h-11"
          >
            <Mark className="size-6 shrink-0 text-primary" />
            SnakeDen
          </Link>
        )}
      </div>
      <nav aria-label="Main" className="flex grow flex-col gap-1">
        {sections.map((section) => (
          <SidebarLink key={section.href} section={section} narrow={narrow} />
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
}: {
  section: Section;
  narrow: boolean;
}) {
  const [path] = useLocation();
  const current = isCurrent(section, path);
  const { href, label, icon: Icon } = section;
  return (
    <Link
      href={href}
      aria-current={current ? "page" : undefined}
      className={cn(
        "group relative flex h-9 items-center gap-3 rounded-lg px-2.5 font-medium transition-colors pointer-coarse:h-11",
        current
          ? "bg-accent text-accent-foreground"
          : "text-muted-foreground hover:bg-foreground/5 hover:text-foreground",
      )}
    >
      <Icon aria-hidden className="size-4 shrink-0" />
      <Label narrow={narrow}>{label}</Label>
      {href === "/activity" && (
        <AttentionCount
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
  if (!narrow) return <span className="truncate">{children}</span>;
  return (
    <span className="pointer-events-none absolute left-full ml-3 rounded-md bg-foreground px-2.5 py-1 text-xs whitespace-nowrap text-background opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100">
      {children}
    </span>
  );
}

/** Counts what is wrong, in the same way as Home and Activity. Unread messages only get a dot. */
function AttentionCount({ className }: { className?: string }) {
  const found = useProblems();
  const unread = useDen("notifications")?.unread ?? 0;
  if (found.length === 0) {
    if (unread === 0) return null;
    return (
      <span className={cn("size-2 rounded-full bg-primary", className)}>
        <span className="sr-only">has unread messages</span>
      </span>
    );
  }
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
  const visible = visibleSections(useDen("machines"));
  const sections = visible.filter(({ href }) => phoneSections.includes(href));
  const more = [
    ...visible.filter(({ href }) => !phoneSections.includes(href)),
    settingsSection,
  ];
  const itemLook =
    "relative flex grow basis-0 flex-col items-center justify-center gap-1 rounded-lg text-xs font-medium";

  return (
    <>
      <nav
        aria-label="Main"
        className="fixed inset-x-0 bottom-0 z-40 flex h-(--bottom-bar) border-t bg-card px-1 pb-[env(safe-area-inset-bottom)] md:hidden"
      >
        {sections.map((section) => {
          const current = isCurrent(section, path);
          return (
            <Link
              key={section.href}
              href={section.href}
              aria-current={current ? "page" : undefined}
              className={cn(
                itemLook,
                current ? "text-primary" : "text-muted-foreground",
              )}
            >
              <section.icon aria-hidden className="size-5" />
              {section.label}
              {section.href === "/activity" && (
                <AttentionCount className="absolute top-1 left-1/2 ml-1.5" />
              )}
            </Link>
          );
        })}
        <button
          type="button"
          aria-haspopup="dialog"
          onClick={() => setMoreOpen(true)}
          className={cn(
            itemLook,
            more.some((section) => isCurrent(section, path))
              ? "text-primary"
              : "text-muted-foreground",
          )}
        >
          <EllipsisIcon aria-hidden className="size-5" />
          More
        </button>
      </nav>
      <Sheet open={moreOpen} onOpenChange={setMoreOpen}>
        <SheetContent
          side="bottom"
          className="gap-0 rounded-t-2xl pb-[max(0.75rem,env(safe-area-inset-bottom))] md:hidden"
        >
          <SheetHeader className="pb-2">
            <SheetTitle className="text-lg font-semibold">More</SheetTitle>
          </SheetHeader>
          <nav aria-label="More" className="flex flex-col px-2">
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
