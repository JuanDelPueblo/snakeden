import { GitCompareArrowsIcon } from "lucide-react";
import { List, ListRow } from "@/web/components/list.tsx";
import { EmptyState } from "@/web/components/notes.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { useDen } from "@/web/live.ts";

export default function ConfigScreen() {
  const configSources = useDen("configSources");
  return (
    <>
      <PageHeader title="Config changes" />
      <SectionCard title="Sources" padded={false}>
        {!configSources && <ListSkeleton />}
        {configSources?.length === 0 && (
          <EmptyState icon={<GitCompareArrowsIcon />} title="No config" />
        )}
        <List>
          {configSources?.map((one) => (
            <ListRow key={one.id} title={one.name} />
          ))}
        </List>
      </SectionCard>
    </>
  );
}
