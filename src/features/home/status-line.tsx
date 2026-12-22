import { CircleCheckIcon } from "lucide-react";
import { LevelIcon } from "@/web/components/notes.tsx";
import { RelativeTime, useNow } from "@/web/components/relative-time.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { useDen, useLive } from "@/web/live.ts";
import type { FoundProblem } from "@/web/problems.ts";

/** A claim about now needs an answer that isn't older than this. */
const freshMs = 60_000;

/** One honest sentence about everything: what is known, and since when if that isn't now. */
export function StatusLine({ problems }: { problems: FoundProblem[] }) {
  const connections = useDen("connections");
  const { connected, heardAt } = useLive();
  const now = useNow();
  const [first] = problems;

  const waiting =
    !connections ||
    connections.some(
      ({ state, answeredAt }) => state === "connecting" && !answeredAt,
    );
  const old =
    !connected && heardAt !== undefined && now - heardAt > freshMs ? (
      <>
        {" "}
        <RelativeTime at={new Date(heardAt).toISOString()} />
      </>
    ) : null;

  return (
    <p
      role="status"
      className="flex min-h-8 items-center gap-2.5 text-2xl font-semibold tracking-tight text-balance"
    >
      {first ? (
        <>
          <LevelIcon level={first.level} className="size-6" />
          <span>
            {problems.length === 1
              ? `1 problem ${old ? "needed" : "needs"} attention`
              : `${problems.length} problems ${old ? "needed" : "need"} attention`}
            {old}
          </span>
        </>
      ) : waiting ? (
        <>
          <Spinner className="size-6 text-muted-foreground" />
          Checking everything
        </>
      ) : (
        <>
          <CircleCheckIcon aria-hidden className="size-6 text-primary" />
          <span>
            All {old ? "was" : "is"} well{old}
          </span>
        </>
      )}
    </p>
  );
}
