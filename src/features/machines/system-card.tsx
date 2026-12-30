import {
  CircleArrowUpIcon,
  CircleCheckIcon,
  CirclePauseIcon,
  DownloadIcon,
  type LucideIcon,
  PlayIcon,
  RotateCwIcon,
  TriangleAlertIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import type { Machine, MachineSystem } from "@/core/types.ts";
import { describeVersion } from "@/core/system-version.ts";
import { useAction } from "@/web/api.ts";
import { Command } from "@/web/components/command.tsx";
import { Fact, Facts } from "@/web/components/facts.tsx";
import { MistakesNote } from "@/web/components/mistakes-note.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { OperationProgress } from "@/web/components/operation-progress.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { formatDate } from "@/web/format.ts";
import { useDen } from "@/web/live.ts";
import { useMachineChange } from "./changes.ts";
import { DebianUpdatesSection } from "./debian-updates.tsx";
import { type SystemState, systemState } from "./system-status.ts";
import { UpdatesSection } from "./updates-card.tsx";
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
  const check = useAction("/api/machines/updates/check");
  const download = useAction("/api/machines/updates/download");
  const resume = useAction("/api/machines/updates/resume");
  const askToRestart = useRestart(machine, system);
  const { restartNeededSince, problem, agentUpdate, updates = {} } = system;
  const { host, newerAgent } = system;
  const { available, pausedAt } = updates;
  const state = systemState(system);
  const isWaiting =
    isBusy ||
    agent.pending ||
    check.pending ||
    download.pending ||
    resume.pending;
  const disabled = isClosed || isWaiting;
  const operations = changeOf("restart", "update-agent");
  const updateOperation = changeOf(
    "download-update",
    "go-back",
    "resume-updates",
    "install-updates",
  );
  const hasNotes =
    available?.isUrgent !== undefined ||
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
            {pausedAt && (
              <Button
                disabled={disabled}
                focusableWhenDisabled
                onClick={() => resume.run({ id })}
              >
                {resume.pending ? <Spinner /> : <PlayIcon />}
                Resume updates
              </Button>
            )}
            {!pausedAt &&
              available &&
              (available.isDownloaded ? (
                <Button
                  disabled={disabled}
                  focusableWhenDisabled
                  onClick={() =>
                    askToRestart({
                      update: { id: available.id, to: available.to },
                    })
                  }
                >
                  <RotateCwIcon />
                  Install update and restart
                </Button>
              ) : (
                <Button
                  disabled={disabled}
                  focusableWhenDisabled
                  onClick={() => download.run({ id, seen: available.id })}
                >
                  {download.pending ? <Spinner /> : <DownloadIcon />}
                  Download update
                </Button>
              ))}
            {!pausedAt && available?.isDownloaded ? (
              <Button
                variant="outline"
                disabled={disabled}
                focusableWhenDisabled
                onClick={() => askToRestart({ withoutUpdating: true })}
              >
                <RotateCwIcon />
                Restart without updating
              </Button>
            ) : (
              <Button
                variant={restartNeededSince ? "default" : "outline"}
                disabled={disabled}
                focusableWhenDisabled
                onClick={() => askToRestart()}
              >
                <RotateCwIcon />
                Restart machine
              </Button>
            )}
          </div>
        </div>
        {hasNotes && (
          <>
            {available?.isUrgent && (
              <ProblemNote>
                The new version closes a serious security hole.
              </ProblemNote>
            )}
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
      {!host && (
        <UpdatesSection
          machine={machine}
          system={system}
          state={state}
          disabled={disabled}
          checkDisabled={outdated !== undefined || isWaiting}
          checkPending={check.pending}
          onCheck={() => check.run({ id })}
          operation={updateOperation}
        />
      )}
    </SectionCard>
  );
}

function SystemHeadline({ state }: { state: SystemState }) {
  switch (state.kind) {
    case "security-update": {
      const title =
        state.isDownloaded && !state.isPaused
          ? "Security update ready to install"
          : "Security update available";
      const detail = [
        state.isDownloaded
          ? `${describeVersion(state.to)} is downloaded.`
          : state.isPaused
            ? `${describeVersion(state.to)} is available.`
            : `${describeVersion(state.to)} downloads by itself at night.`,
        state.isPaused && "Updates are paused.",
        state.failedBefore && "The last attempt didn't work.",
      ]
        .filter(Boolean)
        .join(" ");
      return (
        <StateLine
          icon={CircleArrowUpIcon}
          tone="text-warning"
          title={title}
          detail={detail}
        />
      );
    }
    case "paused": {
      const detail = [
        state.runs && `At the version of ${describeVersion(state.runs)}.`,
        state.newest && `The newest is of ${describeVersion(state.newest)}.`,
      ]
        .filter(Boolean)
        .join(" ");
      return (
        <StateLine
          icon={CirclePauseIcon}
          tone="text-muted-foreground"
          title="Updates are paused"
          detail={detail || undefined}
        />
      );
    }
    case "update-ready":
      return (
        <StateLine
          icon={CircleArrowUpIcon}
          tone="text-muted-foreground"
          title="Update ready to install"
          detail={`${describeVersion(state.to)} is downloaded.`}
        />
      );
    case "update-available":
      return (
        <StateLine
          icon={CircleArrowUpIcon}
          tone="text-muted-foreground"
          title="Update available"
          detail={`${describeVersion(state.to)}${
            state.failedBefore
              ? " won't be tried again by itself."
              : " downloads by itself at night."
          }`}
        />
      );
    case "restart-needed":
      return (
        <StateLine
          icon={RotateCwIcon}
          tone="text-warning"
          title="Restart needed"
          detail={`Since ${formatDate(state.since)}`}
        />
      );
    case "updates-refused":
      return (
        <StateLine
          icon={TriangleAlertIcon}
          tone="text-warning"
          title="Refused an update that SnakeDen hasn't signed"
          detail="If the next one is refused too, somebody may be changing the updates on their way."
        />
      );
    case "updates-failed":
      return (
        <StateLine
          icon={TriangleAlertIcon}
          tone="text-warning"
          title={`The version of ${describeVersion(state.version)} didn't work`}
          detail="The machine went back by itself."
        />
      );
    case "updates-problem":
      return (
        <StateLine
          icon={TriangleAlertIcon}
          tone="text-warning"
          title="Couldn't check for updates"
          detail={state.problem}
        />
      );
    case "current":
      return (
        <StateLine
          icon={CircleCheckIcon}
          tone="text-primary"
          title="No restart needed"
        />
      );
  }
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
