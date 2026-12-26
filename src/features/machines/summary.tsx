import { CloudOffIcon } from "lucide-react";
import type { Machine } from "@/core/types.ts";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { TextLink } from "@/web/components/text-link.tsx";
import { formatDate } from "@/web/format.ts";
import { useRunningOperation } from "@/web/live.ts";
import { connectionPath } from "@/web/paths.ts";

/** Whether a machine is on, and since when. */
export function MachineSummary({
  machine: { id, online, startedAt, offlineSince },
  showConnectionLink = false,
}: {
  machine: Machine;
  /** Adds a direct link to the connection test and advice in Settings, where it isn't already in a link. */
  showConnectionLink?: boolean;
}) {
  const operation = useRunningOperation(id);
  if (operation?.target.kind === "machine" && operation.action === "restart") {
    return "Restarting";
  }
  if (online === null) return "Not known yet";
  if (!online) {
    return (
      <span className="inline-flex flex-wrap items-start gap-x-2 gap-y-1 text-destructive">
        <CloudOffIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
        <span>
          {offlineSince ? (
            <>
              Offline since {formatDate(offlineSince)} (
              <RelativeTime at={offlineSince} />)
            </>
          ) : (
            "Offline"
          )}
        </span>
        {showConnectionLink && (
          <TextLink
            href={connectionPath(`machine/${id}`)}
            className="text-foreground"
          >
            Check connection in Settings
          </TextLink>
        )}
      </span>
    );
  }
  return startedAt ? (
    <>
      Online, started <RelativeTime at={startedAt} />
    </>
  ) : (
    "Online"
  );
}

/** The id that `findProblems` gives to a machine that is offline. */
export const offlineProblem = (machineId: string) => `offline ${machineId}`;
