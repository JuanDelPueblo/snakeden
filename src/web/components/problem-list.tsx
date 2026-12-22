import { cn } from "cn";
import { List, ListRow, RowTime } from "@/web/components/list.tsx";
import { LevelIcon } from "@/web/components/notes.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { Card, SectionCard } from "@/web/components/section-card.tsx";
import { ShowMore } from "@/web/components/show-more.tsx";
import { countProblems, type FoundProblem } from "@/web/problems.ts";

/**
 * What is wrong, each entry leading to where it can be looked into. A phone leaves the explanations to
 * the page behind the link, so that what comes below stays in reach.
 */
export function ProblemList({
  problems,
  withHeading = true,
  here,
}: {
  problems: FoundProblem[];
  /** Turn this off where the page itself already says how many there are. */
  withHeading?: boolean;
  /** The page that this list is on. An entry that leads there isn't a link. */
  here?: string;
}) {
  const list = (
    <ShowMore items={problems} limit={5} what="problems">
      {(shown) => (
        <List label={withHeading ? undefined : "Problems"}>
          {shown.map(({ id, level, title, text, since, href }) => {
            const isLink = href !== here;
            /** Next to the title, where an explanation follows below it. */
            const atTop = text && (isLink ? "md:self-start" : "self-start");
            return (
              <ListRow
                key={id}
                href={isLink ? href : undefined}
                icon={
                  <LevelIcon
                    level={level}
                    className={cn(atTop, atTop && "mt-0.5")}
                  />
                }
                title={title}
                detail={
                  text && (
                    <span className={cn(isLink && "hidden md:inline")}>
                      {text}
                    </span>
                  )
                }
                trailing={
                  since && (
                    <RowTime className={cn(atTop)}>
                      <span className="sr-only">Since </span>
                      <RelativeTime at={since} />
                    </RowTime>
                  )
                }
              />
            );
          })}
        </List>
      )}
    </ShowMore>
  );
  if (!withHeading) return <Card>{list}</Card>;
  return (
    <SectionCard title={countProblems(problems.length)} padded={false}>
      {list}
    </SectionCard>
  );
}
