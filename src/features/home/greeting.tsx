import { LevelIcon } from "@/web/components/notes.tsx";
import { RelativeTime, useNow } from "@/web/components/relative-time.tsx";
import { useDen, useLive } from "@/web/live.ts";
import { countProblems, type FoundProblem } from "@/web/problems.ts";

/** A claim about now needs an answer that isn't older than this. */
const freshMs = 60_000;

/** The top of Home: a greeting, and below it how much is wrong if anything is. */
export function Greeting({ problems }: { problems: FoundProblem[] }) {
  const name = useDen("profile")?.name;
  return (
    <>
      <p className="text-2xl font-semibold tracking-tight text-balance [overflow-wrap:anywhere]">
        {name ? `Welcome, ${name}` : "Welcome"}
      </p>
      <div role="status">
        {problems[0] && (
          <StatusLine level={problems[0].level} count={problems.length} />
        )}
      </div>
    </>
  );
}

/** What is known to be wrong, and since when that is known if it isn't now. */
function StatusLine({
  level,
  count,
}: {
  level: FoundProblem["level"];
  count: number;
}) {
  const connected = useLive("connected");
  const heardAt = useLive("heardAt");
  const now = useNow();
  const isOld = !connected && heardAt !== undefined && now - heardAt > freshMs;
  return (
    <p className="mt-1.5 flex items-center gap-2 text-base font-medium">
      <LevelIcon level={level} className="size-5" />
      {isOld ? (
        <span>
          {countProblems(count).replace(/needs?/, "needed")}{" "}
          <RelativeTime at={new Date(heardAt).toISOString()} />
        </span>
      ) : (
        countProblems(count)
      )}
    </p>
  );
}
