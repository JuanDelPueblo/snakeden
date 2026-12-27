import { cn } from "cn";
import { Maximize2Icon, Minimize2Icon, XIcon } from "lucide-react";
import {
  type ReactNode,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { App } from "@/core/types.ts";
import { Button } from "@/web/components/ui/button.tsx";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/web/components/ui/sheet.tsx";
import { LogView } from "./log-view.tsx";

const width = "clamp(28rem, 42vw, 60rem)";

/**
 * The log of an app. Where there is room for both, it stays open next to the page. Otherwise it covers
 * the page. The connection exists only as long as the panel does.
 */
export function LogPanel({
  app,
  open,
  onClose,
}: {
  app: App;
  open: boolean;
  onClose: () => void;
}) {
  const fitsBeside = useFitsBeside();
  const sheetTitle = useRef<HTMLHeadingElement>(null);
  const title = `${app.name} logs`;
  if (fitsBeside) {
    return (
      open && (
        <DockedPanel title={title} onClose={onClose}>
          <LogView app={app} />
        </DockedPanel>
      )
    );
  }
  return (
    <Sheet open={open} onOpenChange={(next) => !next && onClose()}>
      <SheetContent
        side="bottom"
        // Messages about the logs or a change come up over it.
        data-covers-page
        // The search field would bring up the keyboard over the lines.
        initialFocus={sheetTitle}
        className="gap-0 pt-[env(safe-area-inset-top)] data-[side=bottom]:h-dvh data-[side=bottom]:border-t-0"
      >
        <SheetHeader className="h-14 shrink-0 justify-center py-0 pr-14">
          <SheetTitle
            ref={sheetTitle}
            tabIndex={-1}
            className="truncate font-semibold outline-none"
          >
            {title}
          </SheetTitle>
        </SheetHeader>
        <LogView app={app} />
      </SheetContent>
    </Sheet>
  );
}

function DockedPanel({
  title,
  onClose,
  children,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
}) {
  const [wide, setWide] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const { style } = document.documentElement;
    style.setProperty("--docked-panel", width);
    heading.current?.focus({ preventScroll: true });
    return () => {
      style.removeProperty("--docked-panel");
    };
  }, []);

  return (
    <section
      aria-label={title}
      onKeyDown={(event) => {
        // Keys pressed in a menu of this panel arrive here as well.
        const isInside = event.currentTarget.contains(event.target as Node);
        if (event.key === "Escape" && isInside) onClose();
      }}
      style={{ width: wide ? "100vw" : width }}
      className={cn(
        "fixed top-(--top-chrome) bottom-0 right-0 flex flex-col border-l bg-card animate-in duration-200 fade-in-0 slide-in-from-right-4",
        wide ? "z-45" : "z-30",
      )}
    >
      <div className="flex h-14 shrink-0 items-center gap-1 pr-3 pl-4">
        <h2
          ref={heading}
          tabIndex={-1}
          className="min-w-0 grow truncate text-base font-semibold outline-none"
        >
          {title}
        </h2>
        <Button
          variant="ghost"
          size="icon"
          aria-label={wide ? "Make logs narrower" : "Make logs wider"}
          onClick={() => setWide(!wide)}
        >
          {wide ? <Minimize2Icon /> : <Maximize2Icon />}
        </Button>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Close logs"
          onClick={onClose}
        >
          <XIcon />
        </Button>
      </div>
      {children}
    </section>
  );
}

const beside = matchMedia("(width >= 64rem)");

function useFitsBeside(): boolean {
  return useSyncExternalStore(
    (listener) => {
      beside.addEventListener("change", listener);
      return () => beside.removeEventListener("change", listener);
    },
    () => beside.matches,
  );
}
