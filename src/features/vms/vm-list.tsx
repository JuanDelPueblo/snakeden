import { MonitorIcon, PlayIcon, PlusIcon } from "lucide-react";
import { Link } from "wouter";
import { doing } from "@/core/change-words.ts";
import type { Vm } from "@/core/types.ts";
import { useAction } from "@/web/api.ts";
import { List, ListRow } from "@/web/components/list.tsx";
import { EmptyState } from "@/web/components/notes.tsx";
import { NothingFrom, OutdatedNote } from "@/web/components/outdated-note.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { Card, SectionCard } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { StateBadge } from "@/web/components/state-badge.tsx";
import { Button, buttonVariants } from "@/web/components/ui/button.tsx";
import { formatVmSize } from "@/web/format.ts";
import { useDen, useRunningOperation } from "@/web/live.ts";
import { addVmPath, vmPath } from "@/web/paths.ts";
import { type Outdated, useOutdated } from "@/web/problems.ts";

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
  const canAdd = machines.some(({ canChange }) => canChange);
  const add = (
    <Link href={addVmPath} className={buttonVariants()}>
      <PlusIcon />
      Add VM
    </Link>
  );
  return (
    <>
      <PageHeader title="VMs" actions={canAdd && groups.length > 0 && add} />
      <div className="flex flex-col gap-4">
        {!vms && (
          <Card>
            <ListSkeleton />
          </Card>
        )}
        {vms?.length === 0 && (
          <NothingFrom capability="vms">
            <Card>
              <EmptyState
                icon={<MonitorIcon />}
                title="No VMs"
                action={canAdd && add}
              />
            </Card>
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
          <VmRow key={vm.id} vm={vm} outdated={outdated} />
        ))}
      </List>
    </SectionCard>
  );
}

/** The button goes away while the VM starts. Then the link of its row takes the focus. */
const passFocusOn = (button: HTMLButtonElement) => () => {
  if (document.activeElement !== button) return;
  button.closest("li")?.querySelector("a")?.focus({ preventScroll: true });
};

function VmRow({ vm, outdated }: { vm: Vm; outdated?: Outdated }) {
  const { id, name, state, actions } = vm;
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
      detail={formatVmSize(vm)}
      trailing={
        operation ? (
          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
            <Spinner className="text-primary" />
            {doing(operation)}
          </span>
        ) : (
          <StateBadge
            state={state}
            isOffline={outdated?.reason === "offline"}
            isOld={outdated !== undefined}
          />
        )
      }
      actions={
        !outdated &&
        !operation &&
        actions.includes("start") && (
          <Button
            ref={passFocusOn}
            size="sm"
            variant="outline"
            aria-label={`Start ${name}`}
            disabled={change.pending}
            focusableWhenDisabled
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
