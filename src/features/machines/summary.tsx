import { CloudOffIcon } from "lucide-react";
import type { Machine } from "@/core/types.ts";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { formatDate } from "@/web/format.ts";
import { useRunningOperation } from "@/web/live.ts";
import type { FoundProblem } from "@/web/problems.ts";

/** Whether a machine is on, and since when. */
export function MachineSummary({
  machine: { id, online, startedAt },
  problems,
}: {
  machine: Machine;
  problems: FoundProblem[];
}) {
  const operation = useRunningOperation(id);
  if (operation?.target.kind === "machine" && operation.action === "restart") {
    return "Restarting";
  }
  if (online === null) return "Not known yet";
  if (!online) {
    const since = problems.find((one) => one.id === offlineProblem(id))?.since;
    return (
      <span className="inline-flex items-start gap-1.5 text-destructive">
        <CloudOffIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
        {since ? (
          <span>
            Offline since {formatDate(since)} (<RelativeTime at={since} />)
          </span>
        ) : (
          "Offline"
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
