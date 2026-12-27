import { ChevronRightIcon } from "lucide-react";
import { Link } from "wouter";
import { LevelIcon } from "@/web/components/notes.tsx";
import { RowTime } from "@/web/components/list.tsx";
import { RelativeTime, useNow } from "@/web/components/relative-time.tsx";
import { Card } from "@/web/components/section-card.tsx";
import { useLive } from "@/web/live.ts";
import { countProblems, type FoundProblem } from "@/web/problems.ts";
import { mostUrgent } from "./urgent.ts";

/** A claim about now needs an answer that isn't older than this. */
const freshMs = 60_000;

/** The most time-sensitive problem, and a link to all of them in Activity. */
export function ProblemSummary({ problems }: { problems: FoundProblem[] }) {
  const top = mostUrgent(problems);
  if (!top) return null;
  return (
    <Card variant="panel">
      <div className="p-1.5">
        <Link
          href={top.href}
          className="flex min-h-11 items-center gap-2.5 rounded-lg px-2 py-1.5 font-medium outline-none transition-colors hover:bg-hover focus-visible:ring-2 focus-visible:ring-ring"
        >
          <LevelIcon level={top.level} className="size-5" />
          <span className="min-w-0 grow [overflow-wrap:anywhere]">
            {top.title}
          </span>
          {top.since && (
            <RowTime>
              <RelativeTime at={top.since} />
            </RowTime>
          )}
          <ChevronRightIcon
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground"
          />
        </Link>
      </div>
      <div className="border-t border-border/60 p-1.5">
        <AllProblemsLink count={problems.length} />
      </div>
    </Card>
  );
}

function AllProblemsLink({ count }: { count: number }) {
  const connected = useLive("connected");
  const heardAt = useLive("heardAt");
  const now = useNow();
  const isOld = !connected && heardAt !== undefined && now - heardAt > freshMs;
  return (
    <Link
      href="/activity/problems"
      className="flex min-h-11 items-center gap-x-1 rounded-lg px-2 text-sm text-muted-foreground outline-none transition-colors hover:bg-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="min-w-0">
        <span className="text-foreground">
          {isOld ? (
            <>
              {countProblems(count).replace(/needs?/, "needed")}{" "}
              <RelativeTime at={new Date(heardAt).toISOString()} />
            </>
          ) : (
            countProblems(count)
          )}
        </span>{" "}
        in Activity
      </span>
      <ChevronRightIcon aria-hidden className="ml-auto size-4 shrink-0" />
    </Link>
  );
}
