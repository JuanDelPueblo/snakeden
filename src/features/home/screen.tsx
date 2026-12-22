import { useDen } from "@/web/live.ts";
import { List, ListRow } from "@/web/components/list.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { machinePath } from "@/web/paths.ts";

export default function HomeScreen() {
  const machines = useDen("machines");
  return (
    <>
      <PageHeader title="Home" />
      <SectionCard title="Machines" padded={false}>
        {machines ? (
          <List>
            {machines.map(({ id, name, online }) => (
              <ListRow
                key={id}
                href={machinePath(id)}
                title={name}
                detail={
                  online === null ? "Unknown" : online ? "Online" : "Offline"
                }
              />
            ))}
          </List>
        ) : (
          <ListSkeleton rows={2} />
        )}
      </SectionCard>
    </>
  );
}
