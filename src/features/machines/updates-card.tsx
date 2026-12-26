import {
  CircleArrowUpIcon,
  CircleCheckIcon,
  CirclePauseIcon,
  DownloadIcon,
  HistoryIcon,
  type LucideIcon,
  PlayIcon,
  RefreshCwIcon,
  RotateCwIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { compareVersions, describeVersion } from "@/core/system-version.ts";
import type { Machine, MachineSystem, SystemUpdates } from "@/core/types.ts";
import { send, useAction } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { ExpandableRow } from "@/web/components/expandable-row.tsx";
import { List, ListRow } from "@/web/components/list.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { OperationProgress } from "@/web/components/operation-progress.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ShowMore } from "@/web/components/show-more.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { useMachineChange } from "./changes.ts";
import { useRestart } from "./use-restart.tsx";

/** What waits for the system of a machine, and the way back to an older version. */
export function UpdatesCard({
  machine,
  system,
  seen,
}: {
  machine: Machine;
  system: MachineSystem;
  seen: ReactNode;
}) {
  const { id } = machine;
  const { updates = {} } = system;
  const { outdated, isClosed, isBusy, changeOf } = useMachineChange(machine);
  const check = useAction("/api/machines/updates/check");
  const download = useAction("/api/machines/updates/download");
  const resume = useAction("/api/machines/updates/resume");
  const askToRestart = useRestart(machine, system);
  const operation = changeOf("download-update", "go-back", "resume-updates");
  const isWaiting =
    isBusy || check.pending || download.pending || resume.pending;
  const { available, pausedAt } = updates;
  const disabled = isClosed || isWaiting;
  const isReady = available?.isDownloaded && !pausedAt;

  return (
    <SectionCard
      id="updates"
      title="System updates"
      description={seen}
      padded={false}
    >
      <div className="flex flex-col gap-4 px-4 pt-1 pb-4">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
          <div role="status" className="min-w-0">
            <Summary updates={updates} />
            {updates.checkedAt && (
              <p className="text-muted-foreground">
                Checked <RelativeTime at={updates.checkedAt} />
              </p>
            )}
          </div>
          <div className="flex flex-wrap gap-2 *:grow *:basis-28 @lg:*:grow-0 @lg:*:basis-auto">
            <Button
              variant="outline"
              disabled={outdated !== undefined || isWaiting}
              focusableWhenDisabled
              onClick={() => check.run({ id })}
            >
              {check.pending ? <Spinner /> : <RefreshCwIcon />}
              Check for updates
            </Button>
            {pausedAt ? (
              <Button
                disabled={disabled}
                focusableWhenDisabled
                onClick={() => resume.run({ id })}
              >
                <PlayIcon />
                Resume updates
              </Button>
            ) : (
              available &&
              !isReady && (
                <Button
                  disabled={disabled}
                  focusableWhenDisabled
                  onClick={() => download.run({ id, seen: available.id })}
                >
                  <DownloadIcon />
                  Download update
                </Button>
              )
            )}
            {isReady && (
              <Button
                disabled={disabled}
                focusableWhenDisabled
                onClick={() => askToRestart(available)}
              >
                <RotateCwIcon />
                Install update and restart
              </Button>
            )}
          </div>
        </div>
        {/* What went wrong before it went silent helps nobody now. */}
        {!outdated && <Notes updates={updates} />}
        {operation && (
          <div className="border-t pt-4">
            <OperationProgress operation={operation} />
          </div>
        )}
      </div>
      <OtherVersions machine={machine} system={system} disabled={disabled} />
    </SectionCard>
  );
}

function Notes({
  updates: { problem, isRefused, available, wentBackFrom },
}: {
  updates: SystemUpdates;
}) {
  return (
    <>
      {isRefused ? (
        <ProblemNote title="Refused an update that SnakeDen hasn't signed">
          If the next one is refused too, somebody may be changing the updates
          on their way.
        </ProblemNote>
      ) : (
        problem && (
          <ProblemNote title="Couldn't check for updates">
            {problem}
          </ProblemNote>
        )
      )}
      {available?.isUrgent && (
        <ProblemNote>
          The new version closes a serious security hole.
        </ProblemNote>
      )}
      {available?.failedBefore && (
        <ProblemNote title="The new version didn't work">
          The machine went back by itself. SnakeDen tries again with the next
          version.
        </ProblemNote>
      )}
      {wentBackFrom && (
        <ProblemNote
          title={`The version of ${describeVersion(wentBackFrom)} didn't work`}
        >
          The machine went back by itself.
        </ProblemNote>
      )}
      {available?.problem && (
        <ProblemNote title="Couldn't download the update">
          {available.problem}
        </ProblemNote>
      )}
    </>
  );
}

function Summary({ updates }: { updates: SystemUpdates }) {
  const { available, checkedAt, pausedAt, runs } = updates;
  if (pausedAt) {
    const place = [
      runs && `At the version of ${describeVersion(runs.name)}.`,
      available && `The newest is of ${describeVersion(available.to)}.`,
    ];
    return (
      <State
        icon={CirclePauseIcon}
        title="Updates are paused"
        detail={place.filter(Boolean).join(" ")}
      />
    );
  }
  if (available) {
    const { to, isDownloaded, failedBefore } = available;
    return (
      <State
        icon={CircleArrowUpIcon}
        title={`New version of ${describeVersion(to)}`}
        detail={
          isDownloaded
            ? 'Downloaded. Choose "Install update and restart" to use it.'
            : failedBefore
              ? "Won't be tried again by itself"
              : "Downloads by itself at night"
        }
      />
    );
  }
  if (!checkedAt) return <p className="font-medium">Not checked yet</p>;
  return (
    <State
      icon={CircleCheckIcon}
      title="Up to date"
      detail={runs && `Version of ${describeVersion(runs.name)}`}
    />
  );
}

function State({
  icon: Icon,
  title,
  detail,
}: {
  icon: LucideIcon;
  title: string;
  detail?: string;
}) {
  return (
    <>
      <p className="flex items-start gap-1.5 font-medium">
        <Icon aria-hidden className="mt-0.5 size-4 shrink-0 text-primary" />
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

/** The version from before the last update is still on the machine. All others have to be downloaded. */
function OtherVersions({
  machine: { id, name },
  system: { previous, updates },
  disabled,
}: {
  machine: Machine;
  system: MachineSystem;
  disabled: boolean;
}) {
  const others = (updates?.versions ?? []).filter(
    (one) => one !== previous?.name,
  );
  const rows = [
    ...(previous
      ? [{ name: previous.name, body: { seen: previous.id }, isHere: true }]
      : []),
    ...others.map((version) => ({
      ...{ name: version, body: { version }, isHere: false },
    })),
  ];
  if (rows.length === 0) return null;

  /** While updates are paused, there are newer ones too. */
  const verbFor = (version: string) =>
    updates?.pausedAt &&
    updates.runs &&
    compareVersions(version, updates.runs.name) < 0
      ? "Go"
      : "Go back";
  const ask = ({ name: version, body }: (typeof rows)[number]) =>
    confirm({
      title: `${verbFor(version)} to the version of ${describeVersion(version)} on ${name}?`,
      description:
        "The chosen version starts with the next restart. Updates are paused from then on.",
      action: verbFor(version) === "Go" ? "Go to version" : "Go back",
      run: () => send("/api/machines/go-back", { id, ...body }),
    });

  return (
    <div className="border-t">
      <List>
        <ExpandableRow
          icon={
            <HistoryIcon
              aria-hidden
              className="size-5 shrink-0 text-muted-foreground"
            />
          }
          title={updates?.pausedAt ? "Other versions" : "Older versions"}
        >
          <ShowMore items={rows} limit={5} what="versions">
            {(shown) => (
              <List label="Versions">
                {shown.map((row) => (
                  <ListRow
                    key={row.name}
                    title={describeVersion(row.name)}
                    detail={row.isHere && "Still on this machine"}
                    actions={
                      <Button
                        size="sm"
                        variant="outline"
                        aria-label={`${verbFor(row.name)} to ${describeVersion(row.name)}`}
                        disabled={disabled}
                        focusableWhenDisabled
                        onClick={() => ask(row)}
                      >
                        {verbFor(row.name)}
                      </Button>
                    }
                  />
                ))}
              </List>
            )}
          </ShowMore>
        </ExpandableRow>
      </List>
    </div>
  );
}
