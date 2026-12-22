import { CloudOffIcon, ServerIcon } from "lucide-react";
import type { Machine } from "@/core/types.ts";
import { List, ListRow } from "@/web/components/list.tsx";
import { EmptyState } from "@/web/components/notes.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { UsageBar } from "@/web/components/usage-bar.tsx";
import { useDen } from "@/web/live.ts";
import { machinePath } from "@/web/paths.ts";

export function MachineList() {
  const machines = useDen("machines");
  return (
    <SectionCard title="Machines" padded={false}>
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
              trailing={<MachineState machine={machine} />}
            />
          ))}
        </List>
      )}
    </SectionCard>
  );
}

function MachineState({ machine }: { machine: Machine }) {
  const { online, cpuUse, memory, disk } = machine;
  if (online === false) {
    return (
      <span className="inline-flex items-center gap-1.5 text-destructive">
        <CloudOffIcon aria-hidden className="size-4" />
        Offline
      </span>
    );
  }
  if (cpuUse === undefined && !memory && !disk) {
    return (
      <span className="text-muted-foreground">
        {online ? "Online" : "Not known yet"}
      </span>
    );
  }
  return (
    <div className="grid min-w-0 grow basis-64 grid-cols-3 gap-2">
      {online && <span className="sr-only">Online</span>}
      {cpuUse !== undefined && (
        <UsageBar compact label="Processor" value={cpuUse} />
      )}
      {memory && <UsageBar compact label="Memory" memory={memory} />}
      {disk && <UsageBar compact label="Disk" usage={disk} />}
    </div>
  );
}
