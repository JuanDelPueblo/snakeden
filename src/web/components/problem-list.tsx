import { useLocation } from "wouter";
import { List, ListRow, RowTime } from "@/web/components/list.tsx";
import { LevelIcon } from "@/web/components/notes.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { Card, SectionCard } from "@/web/components/section-card.tsx";
import { ShowMore } from "@/web/components/show-more.tsx";
import { countProblems, type FoundProblem } from "@/web/problems.ts";

/**
 * What is wrong, each entry leading to where it can be looked into. The title alone says what it is, and
 * the page behind the link has the rest.
 */
export function ProblemList({
  problems,
  withHeading = true,
}: {
  problems: FoundProblem[];
  /** Turn this off where the page itself already says how many there are. */
  withHeading?: boolean;
}) {
  const [page] = useLocation();
  const list = (
    <ShowMore items={problems} limit={5} what="problems">
      {(shown) => (
        <List label={withHeading ? undefined : "Problems"}>
          {shown.map(({ id, level, title, since, href }) => (
            <ListRow
              key={id}
              // A change of the machine whose page this is leads nowhere else.
              href={href === page ? undefined : href}
              icon={<LevelIcon level={level} />}
              title={title}
              trailing={
                since && (
                  <RowTime>
                    <span className="sr-only">Since </span>
                    <RelativeTime at={since} />
                  </RowTime>
                )
              }
            />
          ))}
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
