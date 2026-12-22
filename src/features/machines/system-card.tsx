import { CircleArrowUpIcon, CircleCheckIcon, RotateCwIcon } from "lucide-react";
import type { ReactNode } from "react";
import { isUp } from "@/core/machine-care.ts";
import type { Machine, MachineSystem } from "@/core/types.ts";
import { send, useAction } from "@/web/api.ts";
import { AppIcon } from "@/web/components/app-icon.tsx";
import { confirm } from "@/web/components/confirm.tsx";
import { Fact } from "@/web/components/facts.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { StateCard } from "@/web/components/state-card.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { formatDate } from "@/web/format.ts";
import { useDen } from "@/web/live.ts";
import { useMachineChange } from "./changes.ts";

/** What runs on a machine, whether it needs a restart, and the restart itself. */
export function SystemCard({
  machine,
  system,
  seen,
}: {
  machine: Machine;
  system: MachineSystem;
  seen: ReactNode;
}) {
  const { isClosed, isBusy, changeOf } = useMachineChange(machine);
  const update = useAction("/api/machines/update-helper");
  const askToRestart = useRestart(machine, system);
  const { restartNeededSince, problem, helperUpdate } = system;
  const disabled = isClosed || isBusy || update.pending;
  return (
    <StateCard
      title="System"
      description={seen}
      state={
        restartNeededSince ? (
          <span className="flex items-start gap-1.5 font-medium">
            <RotateCwIcon
              aria-hidden
              className="mt-0.5 size-4 shrink-0 text-primary"
            />
            <span>
              Restart needed{" "}
              <span className="font-normal text-muted-foreground">
                since {formatDate(restartNeededSince)}
              </span>
            </span>
          </span>
        ) : (
          <span className="inline-flex items-center gap-1.5 text-muted-foreground">
            <CircleCheckIcon
              aria-hidden
              className="size-4 shrink-0 text-primary"
            />
            No restart needed
          </span>
        )
      }
      actions={
        <Button
          variant={restartNeededSince ? "default" : "outline"}
          disabled={disabled}
          focusableWhenDisabled
          onClick={askToRestart}
        >
          <RotateCwIcon />
          Restart machine
        </Button>
      }
      note={
        (problem || helperUpdate) && (
          <>
            {problem && <ProblemNote>{problem}</ProblemNote>}
            {helperUpdate && (
              <ProblemNote
                level="info"
                action={
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={disabled}
                    focusableWhenDisabled
                    onClick={() => update.run({ id: machine.id })}
                  >
                    <CircleArrowUpIcon />
                    Update program
                  </Button>
                }
              >
                SnakeDen's program on this machine has an update.
              </ProblemNote>
            )}
          </>
        )
      }
      operation={changeOf("restart", "update-helper", "update-periphery")}
      facts={<Fact name="Operating system">{system.name}</Fact>}
    />
  );
}

/** Asks before a restart, with everything that stops. */
function useRestart({ id, name }: Machine, { bootId }: MachineSystem) {
  const isHere = (one: { machineId: string }) => one.machineId === id;
  const apps = useDen("apps")?.filter((one) => isHere(one) && isUp(one)) ?? [];
  const vms = useDen("vms")?.filter((one) => isHere(one) && isUp(one)) ?? [];
  const stops = [...apps, ...vms].length > 0;
  return () =>
    confirm({
      title: `Restart ${name}?`,
      description: stops ? "These stop until it's back:" : undefined,
      details: stops && (
        <ul className="flex flex-col gap-2">
          {[...apps, ...vms]
            .toSorted((a, b) => a.name.localeCompare(b.name))
            .map((one) => (
              <li key={one.id} className="flex items-center gap-2.5">
                <AppIcon
                  name={one.name}
                  src={"icon" in one ? one.icon : undefined}
                  size="sm"
                />
                <span className="min-w-0 font-medium [overflow-wrap:anywhere]">
                  {one.name}
                </span>
              </li>
            ))}
        </ul>
      ),
      action: "Restart machine",
      destructive: true,
      run: () =>
        send("/api/machines/restart", {
          id,
          seen: bootId,
          apps: apps.map((app) => app.id),
        }),
    });
}
