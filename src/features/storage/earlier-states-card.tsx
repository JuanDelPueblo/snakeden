import { HistoryIcon } from "lucide-react";
import type { SnapshotSchedule } from "@/core/types.ts";
import { List, ListRow, RowTime } from "@/web/components/list.tsx";
import { RelativeTime, useNow } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ShowMore } from "@/web/components/show-more.tsx";
import { formatSchedule, formatUpcoming } from "@/web/format.ts";

/** Which folders a machine remembers as they were, and when it does that. */
export function EarlierStatesCard({
  schedules,
  machine,
}: {
  schedules: SnapshotSchedule[];
  machine?: string;
}) {
  const sorted = schedules.toSorted(
    (a, b) => Number(!a.problem) - Number(!b.problem),
  );
  return (
    <SectionCard
      title="Earlier states"
      description={[machine, "How folders were before, kept on the same disks"]
        .filter(Boolean)
        .join(". ")}
      padded={false}
    >
      <ShowMore items={sorted} limit={8} what="folders">
        {(shown) => (
          <List>
            {shown.map((one) => (
              <Row key={one.id} schedule={one} />
            ))}
          </List>
        )}
      </ShowMore>
    </SectionCard>
  );
}

function Row({
  schedule: { folder, schedule, keep, lastAt, nextAt, problem },
}: {
  schedule: SnapshotSchedule;
}) {
  const now = useNow();
  return (
    <ListRow
      icon={
        <HistoryIcon
          aria-hidden
          className="size-5 shrink-0 text-muted-foreground"
        />
      }
      title={folder}
      detail={
        <>
          <span className="block">
            {formatSchedule(schedule, nextAt)}. The last {keep} stay.
          </span>
          {problem && (
            <span className="block font-medium text-warning">{problem}</span>
          )}
        </>
      }
      trailing={
        <RowTime className="basis-full @lg:basis-auto @lg:text-right">
          <span className="block">
            {lastAt ? (
              <>
                Saved <RelativeTime at={lastAt} />
              </>
            ) : (
              "Not saved yet"
            )}
          </span>
          {nextAt && (
            <span className="block">
              Next {formatUpcoming(Date.parse(nextAt), now)}
            </span>
          )}
        </RowTime>
      }
    />
  );
}
