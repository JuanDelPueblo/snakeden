import { ActivityIcon } from "lucide-react";
import { List, ListRow } from "@/web/components/list.tsx";
import { EmptyState } from "@/web/components/notes.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { useDen } from "@/web/live.ts";

export default function ActivityScreen() {
  const alerts = useDen("alerts");
  return (
    <>
      <PageHeader title="Activity" />
      <SectionCard title="Alerts" padded={false}>
        {!alerts && <ListSkeleton />}
        {alerts?.length === 0 && (
          <EmptyState icon={<ActivityIcon />} title="Nothing needs attention" />
        )}
        <List>
          {alerts?.map((one) => (
            <ListRow key={one.id} title={one.title} />
          ))}
        </List>
      </SectionCard>
    </>
  );
}
