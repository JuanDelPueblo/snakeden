import { HardDriveIcon } from "lucide-react";
import { List, ListRow } from "@/web/components/list.tsx";
import { EmptyState } from "@/web/components/notes.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { useDen } from "@/web/live.ts";

export default function StorageScreen() {
  const pools = useDen("pools");
  return (
    <>
      <PageHeader title="Storage" />
      <SectionCard title="Disks" padded={false}>
        {!pools && <ListSkeleton />}
        {pools?.length === 0 && (
          <EmptyState icon={<HardDriveIcon />} title="No storage" />
        )}
        <List>
          {pools?.map((one) => (
            <ListRow key={one.id} title={one.name} />
          ))}
        </List>
      </SectionCard>
    </>
  );
}
