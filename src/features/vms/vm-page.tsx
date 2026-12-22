import { PlayIcon, RotateCwIcon, SquareIcon } from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "wouter";
import type { Operation, Vm, VmAction } from "@/core/types.ts";
import { send, useAction } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { OperationProgress } from "@/web/components/operation-progress.tsx";
import { OutdatedNote } from "@/web/components/outdated-note.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { useNow } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { StateBadge } from "@/web/components/state-badge.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { formatMemory } from "@/web/format.ts";
import { useDen } from "@/web/live.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";
import { machinePath } from "@/web/paths.ts";
import { useOutdated } from "@/web/problems.ts";

const path = "/api/vms/action";
const back = { href: "/vms", label: "VMs" };

/** Most VMs shut down faster than this. */
const patienceMs = 30_000;
/** Until then, the last failure is news. */
const dayMs = 24 * 60 * 60_000;

export function VmPage({ id }: { id: string }) {
  const vms = useDen("vms");
  const vm = vms?.find((one) => one.id === id);
  const machine = useDen("machines")?.find(({ id }) => id === vm?.machineId);
  const now = useNow();
  const outdated = useOutdated(vm?.machineId ?? "");
  // Newest first, so this is the change that runs now or the one that ended last.
  const last = useDen("operations")?.find(({ target }) => target.id === id);

  if (vms && !vm) {
    return (
      <NotFoundScreen
        title="VM not found"
        back={{ href: "/vms", label: "Go to VMs" }}
      />
    );
  }
  const running = last?.status === "running" ? last : undefined;
  const failed =
    last?.problem && now - Date.parse(last.startedAt) < dayMs
      ? last
      : undefined;
  return (
    <>
      <PageHeader
        title={vm?.name ?? "VM"}
        back={back}
        actions={
          vm && !outdated && <Actions vm={vm} isBusy={running !== undefined} />
        }
      />
      {!vm && <CardSkeleton />}
      {vm && (
        <div className="flex flex-col gap-4">
          {outdated && machine && (
            <OutdatedNote machine={machine.name} outdated={outdated} />
          )}
          <div className="grid items-start gap-4 md:grid-cols-2">
            <SectionCard title="State">
              {running ? (
                <>
                  <OperationProgress operation={running} />
                  <Patience operation={running} name={vm.name} />
                </>
              ) : (
                <div className="flex flex-col items-start gap-4">
                  <StateBadge state={vm.state} isOld={outdated !== undefined} />
                  {failed && (
                    <div className="w-full border-t pt-4">
                      <OperationProgress operation={failed} />
                    </div>
                  )}
                </div>
              )}
            </SectionCard>
            <SectionCard title="Details">
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-6 gap-y-2">
                <Detail label="Machine">
                  {machine ? (
                    <Link
                      href={machinePath(machine.id)}
                      className="underline underline-offset-3"
                    >
                      {machine.name}
                    </Link>
                  ) : (
                    vm.machineId
                  )}
                </Detail>
                <Detail label="Processors">{vm.cpus}</Detail>
                <Detail label="Memory">{formatMemory(vm.memoryBytes)}</Detail>
                <Detail label="Starts with the machine">
                  {vm.startsWithMachine ? "Yes" : "No"}
                </Detail>
              </dl>
            </SectionCard>
          </div>
        </div>
      )}
    </>
  );
}

function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="text-right [overflow-wrap:anywhere]">{children}</dd>
    </>
  );
}

function Actions({ vm, isBusy }: { vm: Vm; isBusy: boolean }) {
  const change = useAction(path);
  const { id, name, actions } = vm;
  const disabled = isBusy || change.pending;
  const ask = (action: VmAction, verb: string) =>
    confirm({
      title: `${verb} ${name}?`,
      action: `${verb} VM`,
      destructive: action === "stop",
      run: () => send(path, { id, action }),
    });
  return (
    // Keeps its height while a change runs and no other can start, so that nothing below moves.
    <div className="flex min-h-8 flex-wrap items-center gap-2 pointer-coarse:min-h-10">
      {actions.includes("start") && (
        <Button
          disabled={disabled}
          onClick={() => change.run({ id, action: "start" })}
        >
          <PlayIcon />
          Start VM
        </Button>
      )}
      {actions.includes("restart") && (
        <Button
          variant="outline"
          disabled={disabled}
          onClick={() => ask("restart", "Restart")}
        >
          <RotateCwIcon />
          Restart VM
        </Button>
      )}
      {actions.includes("stop") && (
        <Button
          variant="outline"
          disabled={disabled}
          onClick={() => ask("stop", "Stop")}
        >
          <SquareIcon />
          Stop VM
        </Button>
      )}
    </div>
  );
}

/** A VM decides itself when it shuts down, and some never do. Silence would look like a fault. */
function Patience({
  operation: { action, startedAt },
  name,
}: {
  operation: Operation;
  name: string;
}) {
  const waited = useNow() - Date.parse(startedAt);
  if (action === "start" || waited < patienceMs) return null;
  return (
    <p className="mt-3 text-muted-foreground">
      {name} hasn't reacted yet. Look at its screen, it may be waiting for an
      answer.
    </p>
  );
}
