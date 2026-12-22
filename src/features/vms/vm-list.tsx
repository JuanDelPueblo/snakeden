import { MonitorIcon, PlayIcon } from "lucide-react";
import type { Vm } from "@/core/types.ts";
import { useAction } from "@/web/api.ts";
import { List, ListRow } from "@/web/components/list.tsx";
import { EmptyState } from "@/web/components/notes.tsx";
import { NothingFrom, OutdatedNote } from "@/web/components/outdated-note.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { StateBadge } from "@/web/components/state-badge.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { formatMemory } from "@/web/format.ts";
import { useDen, useRunningOperation } from "@/web/live.ts";
import { vmPath } from "@/web/paths.ts";
import { useOutdated } from "@/web/problems.ts";

export function VmList() {
  const vms = useDen("vms");
  const machines = useDen("machines") ?? [];
  const groups = machines
    .map(({ id, name }) => ({
      id,
      name,
      members: (vms ?? []).filter(({ machineId }) => machineId === id),
    }))
    .filter(({ members }) => members.length > 0);
  return (
    <>
      <PageHeader title="VMs" />
      <div className="flex flex-col gap-4">
        {!vms && (
          <SectionCard title="All VMs" padded={false}>
            <ListSkeleton />
          </SectionCard>
        )}
        {vms?.length === 0 && (
          <NothingFrom capability="vms">
            <div className="rounded-2xl border border-dashed">
              <EmptyState icon={<MonitorIcon />} title="No VMs" />
            </div>
          </NothingFrom>
        )}
        {groups.map(({ id, name, members }) => (
          <MachineVms key={id} id={id} name={name} vms={members} />
        ))}
      </div>
    </>
  );
}

function MachineVms({
  id,
  name,
  vms,
}: {
  id: string;
  name: string;
  vms: Vm[];
}) {
  const outdated = useOutdated(id);
  return (
    <SectionCard title={name} padded={false}>
      {outdated && (
        <div className="px-4 pb-2">
          <OutdatedNote machine={name} outdated={outdated} />
        </div>
      )}
      <List>
        {vms.map((vm) => (
          <VmRow key={vm.id} vm={vm} isOld={outdated !== undefined} />
        ))}
      </List>
    </SectionCard>
  );
}

function VmRow({ vm, isOld }: { vm: Vm; isOld: boolean }) {
  const { id, name, cpus, memoryBytes, state, actions } = vm;
  const operation = useRunningOperation(id);
  const change = useAction("/api/vms/action");
  return (
    <ListRow
      href={vmPath(id)}
      icon={
        <MonitorIcon
          aria-hidden
          className="size-5 shrink-0 text-muted-foreground"
        />
      }
      title={name}
      detail={describeSize({ cpus, memoryBytes })}
      trailing={
        operation ? (
          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
            <Spinner className="text-primary" />
            {operation.steps.findLast(({ status }) => status === "running")
              ?.title ?? operation.title}
          </span>
        ) : (
          <StateBadge state={state} isOld={isOld} />
        )
      }
      actions={
        !isOld &&
        !operation &&
        actions.includes("start") && (
          <Button
            size="sm"
            variant="outline"
            aria-label={`Start ${name}`}
            disabled={change.pending}
            onClick={() => change.run({ id, action: "start" })}
          >
            <PlayIcon />
            Start
          </Button>
        )
      }
    />
  );
}

export function describeSize({
  cpus,
  memoryBytes,
}: Pick<Vm, "cpus" | "memoryBytes">): string {
  return `${cpus} ${cpus === 1 ? "processor" : "processors"}, ${formatMemory(memoryBytes)} of memory`;
}
