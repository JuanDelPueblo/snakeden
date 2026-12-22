import { cn } from "cn";
import { List, ListRow } from "@/web/components/list.tsx";
import { LevelIcon } from "@/web/components/notes.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { ShowMore } from "@/web/components/show-more.tsx";
import type { FoundProblem } from "@/web/problems.ts";

/** What is wrong, each entry leading to where it can be fixed. */
export function ProblemList({
  problems,
  limit = 5,
  brief = false,
  /** The page that this list is on. An entry that leads there isn't a link. */
  here,
}: {
  problems: FoundProblem[];
  limit?: number;
  /** Leaves out the explanations where there is little room. The page behind the link has them. */
  brief?: boolean;
  here?: string;
}) {
  /** Next to the title, where an explanation follows below it. */
  const atTop = brief ? "@4xl:mt-0.5 @4xl:self-start" : "mt-0.5 self-start";
  return (
    <section
      aria-label="Problems"
      className="min-w-0 overflow-hidden rounded-2xl border bg-card"
    >
      <ShowMore items={problems} limit={limit} what="problems">
        {(shown) => (
          <List>
            {shown.map(({ id, level, title, text, since, href }) => (
              <ListRow
                key={id}
                href={href === here ? undefined : href}
                icon={<LevelIcon level={level} className={text && atTop} />}
                title={title}
                detail={
                  text && (
                    <span className={brief ? "hidden @4xl:inline" : undefined}>
                      {text}
                    </span>
                  )
                }
                trailing={
                  since && (
                    <span
                      className={cn(
                        "text-xs text-muted-foreground",
                        text && atTop,
                      )}
                    >
                      <RelativeTime at={since} />
                    </span>
                  )
                }
              />
            ))}
          </List>
        )}
      </ShowMore>
    </section>
  );
}
