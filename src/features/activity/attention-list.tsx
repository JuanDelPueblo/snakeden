import { List, ListRow, RowTime } from "@/web/components/list.tsx";
import { EmptyState, LevelIcon } from "@/web/components/notes.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { countProblems, type FoundProblem } from "@/web/problems.ts";

/** Current problems have a dedicated list. Notifications can outlive their cause. */
export function ProblemsList({ problems }: { problems: FoundProblem[] }) {
  if (!problems.length) return <EmptyState title="No current problems" />;
  return (
    <SectionCard title={countProblems(problems.length)} padded={false}>
      <List label="Problems">
        {problems.map(({ id, level, title, since, href }) => (
          <ListRow
            key={id}
            href={href}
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
    </SectionCard>
  );
}
