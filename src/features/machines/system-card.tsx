import { CircleArrowUpIcon, CircleCheckIcon, RotateCwIcon } from "lucide-react";
import type { ReactNode } from "react";
import type { Machine, MachineSystem } from "@/core/types.ts";
import { useAction } from "@/web/api.ts";
import { Fact } from "@/web/components/facts.tsx";
import { MistakesNote } from "@/web/components/mistakes-note.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { StateCard } from "@/web/components/state-card.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { formatDate } from "@/web/format.ts";
import { useDen } from "@/web/live.ts";
import { useMachineChange } from "./changes.ts";
import { useRestart } from "./use-restart.tsx";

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
  const { outdated, isClosed, isBusy, changeOf } = useMachineChange(machine);
  // Whatever is about an app, a disk or something else with a place of its own is explained there.
  const alerts = useDen("alerts")?.filter(
    ({ id, machineId, level, part = "system", ...about }) =>
      machineId === machine.id &&
      level !== "info" &&
      part === "system" &&
      // The state of the card says that already.
      !id.endsWith("/restart") &&
      // The list of the mistakes says more.
      !id.endsWith("/git") &&
      !about.isAboutGit &&
      !(about.appId || about.vmId || about.poolId) &&
      !(about.isAboutStorage || about.diskId),
  );
  const update = useAction("/api/machines/update-agent");
  const askToRestart = useRestart(machine, system);
  const { restartNeededSince, problem, agentUpdate } = system;
  const disabled = isClosed || isBusy || update.pending;
  return (
    <StateCard
      id="system"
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
          onClick={() => askToRestart()}
        >
          <RotateCwIcon />
          Restart machine
        </Button>
      }
      note={
        (problem ||
          agentUpdate ||
          outdated?.problem ||
          machine.mistakesInGit ||
          (alerts && alerts.length > 0)) && (
          <>
            {machine.mistakesInGit && (
              <MistakesNote
                title="Nothing from machine.toml is taken over until this is right"
                mistakes={machine.mistakesInGit}
              />
            )}
            {outdated?.problem && <ProblemNote>{outdated.problem}</ProblemNote>}
            {alerts?.map(({ id, level, title, text }) => (
              <ProblemNote key={id} level={level} title={title}>
                {text}
              </ProblemNote>
            ))}
            {problem && <ProblemNote>{problem}</ProblemNote>}
            {agentUpdate && (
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
      operation={changeOf("restart", "update-agent")}
      facts={<Fact name="Operating system">{system.name}</Fact>}
    />
  );
}
