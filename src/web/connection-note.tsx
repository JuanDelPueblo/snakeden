import { cn } from "cn";
import { CloudOffIcon, HouseWifiIcon } from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { inOtherDen } from "@/web/dens.ts";
import { connect, useDen, useLive } from "@/web/live.ts";

/** Most breaks in the connection heal before anyone would have read about them. */
const patienceMs = 2000;
/** The main den can take a moment on a slow line, and nobody should leave it for that. */
const otherMs = 4000;

/** Whether there has been no connection for longer than a page needs to open. */
export function useIsLost(ms = patienceMs): boolean {
  const connected = useLive("connected");
  const [lost, setLost] = useState(false);

  useEffect(() => {
    if (connected) {
      setLost(false);
      return;
    }
    const timer = setTimeout(() => setLost(true), ms);
    return () => clearTimeout(timer);
  }, [connected, ms]);

  return lost && !connected;
}

const actionLook =
  "relative inline-flex min-h-7 items-center rounded-md px-1.5 font-medium pointer-coarse:after:absolute pointer-coarse:after:-inset-2 whitespace-nowrap underline underline-offset-3";

/** Says that the connection is lost and how old everything on screen is, and where the other den is. */
export function ConnectionNote() {
  const ref = useRef<HTMLDivElement>(null);
  const heardAt = useLive("heardAt");
  const isDropping = useLive("isDropping");
  const isLost = useIsLost();
  const isLong = useIsLost(otherMs);
  const dens = useDen("dens");
  const home = dens?.role === "main" ? dens.home : undefined;

  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const { style } = document.documentElement;
    const measure = () =>
      style.setProperty(
        "--connection-note",
        `${Math.ceil(node.getBoundingClientRect().height)}px`,
      );
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => {
      observer.disconnect();
      style.removeProperty("--connection-note");
    };
  }, []);

  return (
    <div ref={ref} role="status">
      {/* While it keeps dropping, nothing in here changes, so it is read out only once. */}
      {(isDropping || isLost) && (
        <Note icon={<CloudOffIcon aria-hidden className="text-warning" />}>
          {isDropping ? (
            // It stays next to the icon when it needs a second line.
            <span className="max-w-[calc(100%-1.5rem)]">
              Connection keeps dropping. Reload the page or restart your
              browser.
            </span>
          ) : (
            <span>
              Not connected.
              {heardAt !== undefined && (
                <>
                  {" "}
                  Last updated{" "}
                  <RelativeTime at={new Date(heardAt).toISOString()} />.
                </>
              )}
            </span>
          )}
          <button type="button" onClick={connect} className={actionLook}>
            Try again
          </button>
          {/* A page of its own, because a browser lets no page ask another den in the background. */}
          {(isDropping || isLong) && home && (
            <a href={inOtherDen(home.url)} className={actionLook}>
              Open home den
            </a>
          )}
        </Note>
      )}
      {!isDropping && !isLost && dens?.role === "home" && (
        <Note
          isQuiet
          icon={<HouseWifiIcon aria-hidden className="text-muted-foreground" />}
        >
          <span>
            {dens.main.answers
              ? "You're in the home den. The main den answers."
              : "You're in the home den. The main den doesn't answer."}
          </span>
          {dens.main.answers && (
            <a href={inOtherDen(dens.main.url)} className={actionLook}>
              Open main den
            </a>
          )}
        </Note>
      )}
    </div>
  );
}

function Note({
  icon,
  isQuiet = false,
  children,
}: {
  icon: ReactNode;
  isQuiet?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex flex-wrap items-center justify-center gap-x-2 border-t border-border/60 px-4 py-1 animate-in fade-in-0 [&_svg]:size-4 [&_svg]:shrink-0",
        isQuiet ? "bg-muted" : "bg-warning-surface",
      )}
    >
      {icon}
      {children}
    </div>
  );
}
