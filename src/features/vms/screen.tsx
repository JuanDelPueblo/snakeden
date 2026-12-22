import { MonitorIcon } from "lucide-react";
import { List, ListRow } from "@/web/components/list.tsx";
import { EmptyState } from "@/web/components/notes.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { useDen } from "@/web/live.ts";

export default function VmsScreen() {
  const vms = useDen("vms");
  return (
    <>
      <PageHeader title="VMs" />
      <SectionCard title="All VMs" padded={false}>
        {!vms && <ListSkeleton />}
        {vms?.length === 0 && (
          <EmptyState icon={<MonitorIcon />} title="No VMs" />
        )}
        <List>
          {vms?.map((one) => (
            <ListRow key={one.id} title={one.name} />
          ))}
        </List>
      </SectionCard>
    </>
  );
}
