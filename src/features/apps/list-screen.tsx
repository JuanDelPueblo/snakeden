import { BoxesIcon } from "lucide-react";
import { AppIcon } from "@/web/components/app-icon.tsx";
import { List, ListRow } from "@/web/components/list.tsx";
import { EmptyState } from "@/web/components/notes.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { StateBadge } from "@/web/components/state-badge.tsx";
import { useDen } from "@/web/live.ts";
import { appPath } from "@/web/paths.ts";

export default function AppsScreen() {
  const apps = useDen("apps");
  return (
    <>
      <PageHeader title="Apps" />
      <SectionCard title="All apps" padded={false}>
        {!apps && <ListSkeleton rows={6} />}
        {apps?.length === 0 && (
          <EmptyState icon={<BoxesIcon />} title="No apps yet" />
        )}
        {apps && apps.length > 0 && (
          <List>
            {apps.map(({ id, name, icon, description, state }) => (
              <ListRow
                key={id}
                href={appPath(id)}
                icon={<AppIcon name={name} src={icon} />}
                title={name}
                detail={description}
                trailing={<StateBadge state={state} />}
              />
            ))}
          </List>
        )}
      </SectionCard>
    </>
  );
}
