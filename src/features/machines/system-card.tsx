import {
  CircleArrowUpIcon,
  CircleCheckIcon,
  type LucideIcon,
  RotateCwIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import type { Machine, MachineSystem } from "@/core/types.ts";
import { useAction } from "@/web/api.ts";
import { Command } from "@/web/components/command.tsx";
import { Fact, Facts } from "@/web/components/facts.tsx";
import { MistakesNote } from "@/web/components/mistakes-note.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { OperationProgress } from "@/web/components/operation-progress.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { formatDate } from "@/web/format.ts";
import { useDen } from "@/web/live.ts";
import { useMachineChange } from "./changes.ts";
import { DebianUpdatesSection } from "./debian-updates.tsx";
import { type SystemState, systemState } from "./system-status.ts";
import { useRestart } from "./use-restart.tsx";

/** What runs on a machine, its updates, and the restart or install that goes with them. */
export function SystemCard({
  machine,
  system,
  seen,
}: {
  machine: Machine;
  system: MachineSystem;
  seen: ReactNode;
}) {
  const { id } = machine;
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
  const agent = useAction("/api/machines/update-agent");
  const askToRestart = useRestart(machine, system);
  const { restartNeededSince, problem, agentUpdate, updates = {} } = system;
  const { host, newerAgent } = system;
  const state = systemState(system);
  const disabled = isClosed || isBusy || agent.pending;
  const operations = changeOf("restart", "update-agent");
  const updateOperation = changeOf("go-back", "install-updates");
  const hasNotes =
    machine.mistakesInGit !== undefined ||
    outdated?.problem !== undefined ||
    (alerts && alerts.length > 0) ||
    problem !== undefined ||
    newerAgent !== undefined ||
    agentUpdate === true;

  return (
    <SectionCard id="system" title="System" description={seen} padded={false}>
      <div className="flex flex-col gap-4 pt-3 pb-4">
        {/* Nobody in a container knows whether the machine needs a restart, or can restart it. */}
        <div
          className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3"
          hidden={host === "container"}
        >
          <div role="status" className="min-w-0">
            <SystemHeadline state={state} />
          </div>
          <div className="flex flex-wrap gap-2 *:grow *:basis-28 @lg:*:grow-0 @lg:*:basis-auto">
            <Button
              variant={restartNeededSince ? "default" : "outline"}
              disabled={disabled}
              focusableWhenDisabled
              onClick={askToRestart}
            >
              <RotateCwIcon />
              Restart machine
            </Button>
          </div>
        </div>
        {hasNotes && (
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
            {newerAgent && host === "container" && (
              <ProblemNote level="info">
                SnakeDen's program on this machine has an update. Change its
                version to {newerAgent} in the custom app.
              </ProblemNote>
            )}
            {newerAgent && host === "debian" && (
              <Command
                command={`curl -fsSL ${location.origin}/agent/install.sh | sh -s -- ${location.origin} --update`}
              >
                SnakeDen's program on this machine has an update. Run this
                command on the machine:
              </Command>
            )}
            {agentUpdate && (
              <ProblemNote
                level="info"
                action={
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={disabled}
                    focusableWhenDisabled
                    onClick={() => agent.run({ id })}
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
        )}
        {operations && (
          <div className="border-t pt-4">
            <OperationProgress operation={operations} />
          </div>
        )}
        <div className={host === "container" ? "" : "border-t pt-3"}>
          <Facts>
            <Fact name="Operating system">{system.name}</Fact>
          </Facts>
          {host && (
            <p className="mt-2 text-muted-foreground">
              {host === "debian"
                ? "SnakeDen runs the apps and looks after what machine.toml names."
                : "SnakeDen only runs the apps on this machine."}
            </p>
          )}
        </div>
      </div>
      {host === "debian" && (updates.debian || updates.problem) && (
        <DebianUpdatesSection
          machine={machine}
          updates={updates}
          disabled={disabled}
          operation={updateOperation}
        />
      )}
    </SectionCard>
  );
}

function SystemHeadline({ state }: { state: SystemState }) {
  return state.kind === "restart-needed" ? (
    <StateLine
      icon={RotateCwIcon}
      tone="text-warning"
      title="Restart needed"
      detail={`Since ${formatDate(state.since)}`}
    />
  ) : (
    <StateLine
      icon={CircleCheckIcon}
      tone="text-primary"
      title="No restart needed"
    />
  );
}

function StateLine({
  icon: Icon,
  title,
  detail,
  tone = "text-muted-foreground",
}: {
  icon: LucideIcon;
  title: string;
  detail?: string;
  tone?: string;
}) {
  return (
    <>
      <p className="flex items-start gap-1.5 font-medium">
        <Icon aria-hidden className={`mt-0.5 size-4 shrink-0 ${tone}`} />
        <span className="min-w-0 [overflow-wrap:anywhere]">{title}</span>
      </p>
      {detail && (
        <p className="text-muted-foreground [overflow-wrap:anywhere]">
          {detail}
        </p>
      )}
    </>
  );
}
