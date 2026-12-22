import { WorkflowIcon } from "lucide-react";
import { List, ListRow } from "@/web/components/list.tsx";
import { EmptyState } from "@/web/components/notes.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { useDen } from "@/web/live.ts";

export default function AutomationsScreen() {
  const automations = useDen("automations");
  return (
    <>
      <PageHeader title="Automations" />
      <SectionCard title="All automations" padded={false}>
        {!automations && <ListSkeleton />}
        {automations?.length === 0 && (
          <EmptyState icon={<WorkflowIcon />} title="No automations" />
        )}
        <List>
          {automations?.map((one) => (
            <ListRow key={one.id} title={one.name} />
          ))}
        </List>
      </SectionCard>
    </>
  );
}
