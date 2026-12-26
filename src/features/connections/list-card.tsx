import { useMemo } from "react";
import {
  type ListedConnection,
  listConnections,
} from "@/core/connection-list.ts";
import { List, ListRow } from "@/web/components/list.tsx";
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

/** Agents, backup destinations and ntfy have checks on their own pages. */
export function GeneralConnections() {
  const all = useConnections();
  const now = useNow();
  if (!all) return <ListSkeleton rows={2} />;
  const services = all
    .filter((one) => one.kind === "service" && one.id !== "ntfy")
    .sort(
      (a, b) => Number(needsAttention(b, now)) - Number(needsAttention(a, now)),
    );
  const dens = all.filter((one) => one.kind === "den");
  return (
    <div id="connections" className="flex flex-col gap-4 empty:hidden">
      {dens.length > 0 && (
        <SectionCard title="Dens" padded={false}>
          <List>
            {dens.map((one) => (
              <ConnectionRow key={one.id} connection={one} />
            ))}
          </List>
        </SectionCard>
      )}
      {services.length > 0 && (
        <SectionCard title="Shared services" padded={false}>
          <List>
            {services.map((one) => (
              <ConnectionRow key={one.id} connection={one} />
            ))}
          </List>
        </SectionCard>
      )}
    </div>
  );
}

export function ConnectionRow({
  connection,
}: {
  connection: ListedConnection;
}) {
  return (
    <ListRow
      href={connectionPath(connection.id)}
      icon={<ConnectionIcon connection={connection} />}
      title={connection.name}
      detail={connection.purpose}
      trailing={<ConnectionState connection={connection} />}
    />
  );
}
