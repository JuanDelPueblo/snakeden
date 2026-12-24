import { cn } from "cn";
import { newestTag } from "@/config/source.ts";
import type { Automation, Project } from "@/core/types.ts";
import { RelativeTime, useNow } from "@/web/components/relative-time.tsx";
import { formatDate, formatSchedule, formatUpcoming } from "@/web/format.ts";

const lateMs = 10 * 60_000;

/** "sam/notes" for a repo at GitHub, and otherwise its address. */
const nameOf = ({ repo }: Project) =>
  repo.replace(/^https:\/\/(github\.com\/)?/, "").replace(/\.git$/, "");

const newsOf = (project: Project) =>
  project.ref === newestTag
    ? `When ${nameOf(project)} has a new version`
    : `When ${nameOf(project)} has something new on ${project.ref}`;

/** When an automation runs next, and what decides that. */
export function NextRunText({
  automation: { nextRunAt, running, schedule, waitsFor, isOff, builds },
}: {
  automation: Automation;
}) {
  const now = useNow();
  // By now, something has kept it from starting, or nobody has heard that it did.
  const isLate = !running && nextRunAt && now - Date.parse(nextRunAt) > lateMs;
  return (
    <div className="min-w-0">
      {isOff && <p>Off</p>}
      {nextRunAt && (
        <p>
          {isLate ? (
            <>
              Was due <RelativeTime at={nextRunAt} />
            </>
          ) : (
            <>
              Runs{" "}
              <time dateTime={nextRunAt} title={formatDate(nextRunAt)}>
                {formatUpcoming(Date.parse(nextRunAt), now)}
              </time>
            </>
          )}
        </p>
      )}
      {(schedule || !nextRunAt) && (
        <p
          className={cn(
            "text-muted-foreground [overflow-wrap:anywhere]",
            // A narrow row has no room for both, and the next time says more.
            (nextRunAt || isOff) && "hidden @3xl:block",
          )}
        >
          {schedule
            ? `${formatSchedule(schedule, nextRunAt)}${builds?.folder ? ", and when its files change" : ""}`
            : waitsFor
              ? newsOf(waitsFor)
              : "Only when you run it"}
        </p>
      )}
    </div>
  );
}
