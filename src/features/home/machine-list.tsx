import { CloudOffIcon, ServerIcon } from "lucide-react";
import type { Machine } from "@/core/types.ts";
import { List, ListRow } from "@/web/components/list.tsx";
import {
  MachineUsage,
  MachineUsageLegend,
} from "@/web/components/machine-usage.tsx";
import { EmptyState } from "@/web/components/notes.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { useDen } from "@/web/live.ts";
import { machinePath } from "@/web/paths.ts";

export function MachineList() {
  const machines = useDen("machines");
  return (
    <SectionCard title="Machines" padded={false}>
      <MachineUsageLegend
        machines={(machines ?? []).filter(({ online }) => online !== false)}
        className="px-4 pb-2"
      />
      {!machines && <ListSkeleton rows={2} />}
      {machines?.length === 0 && (
        <EmptyState icon={<ServerIcon />} title="No machines" />
      )}
      {machines && machines.length > 0 && (
        <List>
          {machines.map((machine) => (
            <ListRow
              key={machine.id}
              href={machinePath(machine.id)}
              title={machine.name}
              detail={
                machine.online !== false && (
                  <MachineUsage machine={machine} className="mt-2 mb-1.5" />
                )
              }
              trailing={<MachineState machine={machine} />}
            />
          ))}
        </List>
      )}
    </SectionCard>
  );
}

function MachineState({ machine: { online } }: { machine: Machine }) {
  if (online === false) {
    return (
      <span className="inline-flex items-center gap-1.5 text-destructive">
        <CloudOffIcon aria-hidden className="size-4" />
        Offline
      </span>
    );
  }
  return online === null ? (
    <span className="text-muted-foreground">Not known yet</span>
  ) : (
    <span className="sr-only">Online</span>
  );
}
