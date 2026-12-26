import { UnplugIcon } from "lucide-react";
import { useMemo } from "react";
import { listConnections } from "@/core/connection-list.ts";
import { List, ListRow } from "@/web/components/list.tsx";
import { EmptyState } from "@/web/components/notes.tsx";
import { useNow } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { useDen } from "@/web/live.ts";
import { connectionPath } from "@/web/paths.ts";
import { ConnectionIcon, ConnectionState, needsAttention } from "./parts.tsx";

/** Everything that the den depends on, as the live state has it. */
export function useConnections() {
  const alerts = useDen("alerts");
  const apps = useDen("apps");
  const backups = useDen("backups");
  const connections = useDen("connections");
  const dens = useDen("dens");
  const machines = useDen("machines");
  const vms = useDen("vms");
  return useMemo(
    () =>
      connections &&
      machines &&
      listConnections({
        ...{ alerts, apps, backups, connections, dens, machines, vms },
      }),
    [alerts, apps, backups, connections, dens, machines, vms],
  );
}

/** In Settings. Those that need a hand come first. */
export function ConnectionsCard() {
  const all = useConnections();
  const now = useNow();
  const sorted = all?.toSorted(
    (a, b) => Number(needsAttention(b, now)) - Number(needsAttention(a, now)),
  );
  return (
    <SectionCard id="connections" title="Connections" padded={false}>
      {!sorted && <ListSkeleton rows={3} />}
      {sorted?.length === 0 && (
        <EmptyState icon={<UnplugIcon />} title="No connections yet" />
      )}
      {sorted && sorted.length > 0 && (
        <List>
          {sorted.map((one) => (
            <ListRow
              key={one.id}
              href={connectionPath(one.id)}
              icon={<ConnectionIcon connection={one} />}
              title={one.name}
              detail={one.purpose}
              trailing={<ConnectionState connection={one} />}
            />
          ))}
        </List>
      )}
    </SectionCard>
  );
}
