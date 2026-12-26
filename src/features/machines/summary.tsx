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
  /** Adds a direct link to the connection test when the summary is outside a link. */
  showConnectionLink?: boolean;
}) {
  const operation = useRunningOperation(id);
  const restarting =
    operation?.target.kind === "machine" && operation.action === "restart";
  return (
    <span className="inline-flex flex-wrap items-center gap-x-3 gap-y-1">
      {restarting ? (
        <span>Restarting</span>
      ) : online === null ? (
        <span>Not known yet</span>
      ) : online ? (
        <span>
          Online
          {startedAt && (
            <>
              , started <RelativeTime at={startedAt} />
            </>
          )}
        </span>
      ) : (
        <span className="inline-flex items-start gap-2 text-destructive">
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
        </span>
      )}
      {showConnectionLink && (
        <TextLink
          href={connectionPath(`machine/${id}`)}
          className="text-foreground"
        >
          Check connection
        </TextLink>
      )}
    </span>
  );
}

/** The id that `findProblems` gives to a machine that is offline. */
export const offlineProblem = (machineId: string) => `offline ${machineId}`;
