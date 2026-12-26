import {
  PlayIcon,
  RotateCwIcon,
  SlidersHorizontalIcon,
  SquareIcon,
  TerminalIcon,
} from "lucide-react";
import { Link } from "wouter";
import type { Operation, Vm, VmAction } from "@/core/types.ts";
import { send, useAction } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { Fact } from "@/web/components/facts.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { NothingFrom, OutdatedNote } from "@/web/components/outdated-note.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { RecentChanges, useResult } from "@/web/components/recent-changes.tsx";
import { useNow } from "@/web/components/relative-time.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { StateBadge } from "@/web/components/state-badge.tsx";
import { StateCard, useSteadyActions } from "@/web/components/state-card.tsx";
import { TextLink } from "@/web/components/text-link.tsx";
import { Button, buttonVariants } from "@/web/components/ui/button.tsx";
import { useIsHome } from "@/web/dens.ts";
import { formatMemory } from "@/web/format.ts";
import { useDen, useRunningOperation } from "@/web/live.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";
import {
  machinePath,
  poolPath,
  vmConsolePath,
  vmCopiesPath,
  vmSettingsPath,
} from "@/web/paths.ts";
import { useOutdated } from "@/web/problems.ts";
import { NetworkCard } from "./network-card.tsx";
import { StatesCard } from "./states-card.tsx";
import { RemoveCard } from "./remove-card.tsx";

const path = "/api/vms/action";
const back = { href: "/vms", label: "VMs" };

/** Most VMs shut down faster than this. */
const patienceMs = 30_000;

export function VmPage({ id }: { id: string }) {
  const vms = useDen("vms");
  const vm = vms?.find((one) => one.id === id);
  const machineId = id.split("/")[0]!;
  const outdated = useOutdated(machineId);
  const running = useRunningOperation(id);
  const machine = useDen("machines")?.find((one) => one.id === machineId);
  const canChange = vm && machine?.canChange;
  if (vms && !vm) {
    if (vms.length === 0 && outdated) {
      return (
        <>
          <PageHeader title="VM" back={back} />
          <NothingFrom capability="vms">{null}</NothingFrom>
        </>
      );
    }
    return (
      <NotFoundScreen
        title="VM not found"
        back={{ href: "/vms", label: "Go to VMs" }}
      />
    );
  }
  return (
    <>
      <PageHeader
        title={vm?.name ?? "VM"}
        back={back}
        actions={
          canChange &&
          !outdated && (
            <>
              {vm?.state === "running" && (
                <Link
                  href={vmConsolePath(id)}
                  className={buttonVariants({ variant: "outline" })}
                >
                  <TerminalIcon />
                  Open console
                </Link>
              )}
              <Link
                href={vmSettingsPath(id)}
                className={buttonVariants({ variant: "outline" })}
              >
                <SlidersHorizontalIcon />
                Change settings
              </Link>
            </>
          )
        }
      />
      {!vm && <CardSkeleton />}
      {vm && (
        <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,5fr)_minmax(0,4fr)]">
          <div className="flex flex-col gap-4">
            <VmState vm={vm} />
            {vm.network && (
              <NetworkCard
                vm={vm}
                network={vm.network}
                isOld={outdated !== undefined}
              />
            )}
            {canChange && !outdated && vm.states && (
              <StatesCard
                vm={vm}
                states={vm.states}
                disabled={running !== undefined}
              />
            )}
          </div>
          <div className="flex min-w-0 flex-col gap-4">
            <RecentChanges kind="vm" id={id} />
            {canChange && !outdated && (
              <RemoveCard
                vm={vm}
                machine={machine.name}
                disabled={running !== undefined}
              />
            )}
          </div>
        </div>
      )}
    </>
  );
}

function VmState({ vm }: { vm: Vm }) {
  const { id, name, machineId, state, cpus, memoryBytes, problem } = vm;
  const machine = useDen("machines")?.find((one) => one.id === machineId);
  const outdated = useOutdated(machineId);
  const running = useRunningOperation(id);
  const result = useResult(id);
  const isHome = useIsHome();
  const actions = useSteadyActions(
    (Object.keys(verbs) as VmAction[]).filter((action) =>
      vm.actions.includes(action),
    ),
    running !== undefined || state === "starting",
  );
  return (
    <StateCard
      state={
        <StateBadge
          state={state}
          isOffline={outdated?.reason === "offline"}
          isOld={outdated !== undefined}
        />
      }
      actions={
        !outdated &&
        actions.length > 0 && (
          <Actions vm={vm} actions={actions} isBusy={!!running} />
        )
      }
      note={
        outdated && machine ? (
          <OutdatedNote machine={machine.name} outdated={outdated} />
        ) : running ? (
          <Patience operation={running} name={name} />
        ) : (
          problem && <ProblemNote>{problem}</ProblemNote>
        )
      }
      operation={running ?? result}
      facts={
        <>
          <Fact name="Machine">
            {machine ? (
              <TextLink href={machinePath(machine.id)}>{machine.name}</TextLink>
            ) : (
              machineId
            )}
          </Fact>
          {/* The card of the network says that too. */}
          {vm.address && !vm.network && (
            <Fact name="Address">
              <span className="[overflow-wrap:anywhere] select-all">
                {vm.address}
              </span>
            </Fact>
          )}
          <Fact name="Threads">{cpus}</Fact>
          <Fact name="Memory">{formatMemory(memoryBytes)}</Fact>
          {vm.disk && <DiskFact machineId={machineId} disk={vm.disk} />}
          {!isHome &&
            machine?.canChange &&
            vm.disk &&
            !vm.disk.startsWith("/") && (
              <Fact name="Backup">
                <TextLink href={vmCopiesPath(vm.id, "vm")}>
                  View disk copies
                </TextLink>
              </Fact>
            )}
          <Fact name="Starts with the machine">
            {vm.startsWithMachine ? "Yes" : "No"}
          </Fact>
        </>
      }
    />
  );
}

/** The disk, with a link to the pool that it's on. */
function DiskFact({ machineId, disk }: { machineId: string; disk: string }) {
  const name = disk.replace(/^\/mnt\//, "").split("/")[0]!;
  const pool = useDen("pools")?.find(({ id }) => id === `${machineId}/${name}`);
  return (
    <Fact name="Disk">
      {pool ? <TextLink href={poolPath(pool.id)}>{disk}</TextLink> : disk}
    </Fact>
  );
}

const verbs = {
  start: { verb: "Start", icon: PlayIcon },
  restart: { verb: "Restart", icon: RotateCwIcon },
  stop: { verb: "Stop", icon: SquareIcon },
};

function Actions({
  vm: { id, name },
  actions,
  isBusy,
}: {
  vm: Vm;
  actions: VmAction[];
  isBusy: boolean;
}) {
  const change = useAction(path);
  const run = (action: VmAction, verb: string) =>
    action === "start"
      ? void change.run({ id, action })
      : confirm({
          title: `${verb} ${name}?`,
          action: `${verb} VM`,
          destructive: action === "stop",
          run: () => send(path, { id, action }),
        });
  return actions.map((action) => {
    const { verb, icon: Icon } = verbs[action];
    return (
      <Button
        key={action}
        variant={action === "start" ? "default" : "outline"}
        disabled={isBusy || change.pending}
        focusableWhenDisabled
        onClick={() => run(action, verb)}
      >
        <Icon />
        {verb} VM
      </Button>
    );
  });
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
    <p className="text-muted-foreground">
      {name} hasn't reacted yet. Look at its screen, it may be waiting for an
      answer.
    </p>
  );
}
