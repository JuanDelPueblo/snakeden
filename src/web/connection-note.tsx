import { CloudOffIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { connect, useLive } from "@/web/live.ts";

/** Most breaks in the connection heal before anyone would have read about them. */
const patienceMs = 2000;

/** Whether there has been no connection for longer than a page needs to open. */
export function useIsLost(): boolean {
  const connected = useLive("connected");
  const [lost, setLost] = useState(false);

  useEffect(() => {
    if (connected) {
      setLost(false);
      return;
    }
    const timer = setTimeout(() => setLost(true), patienceMs);
    return () => clearTimeout(timer);
  }, [connected]);

  return lost && !connected;
}

/** Says that the connection is lost and how old everything on screen is. */
export function ConnectionNote() {
  const heardAt = useLive("heardAt");
  const isLost = useIsLost();
  return (
    <div role="status">
      {isLost && (
        <div className="flex items-center justify-center gap-2 border-y bg-warning-surface px-4 py-1 animate-in fade-in-0">
          <CloudOffIcon aria-hidden className="size-4 shrink-0 text-warning" />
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
          <button
            type="button"
            onClick={connect}
            className="relative min-h-7 rounded-md px-1.5 font-medium pointer-coarse:after:absolute pointer-coarse:after:-inset-2 whitespace-nowrap underline underline-offset-3"
          >
            Try again
          </button>
        </div>
      )}
    </div>
  );
}
