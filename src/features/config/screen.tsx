import { cn } from "cn";
import {
  CheckIcon,
  CircleCheckIcon,
  GitCompareArrowsIcon,
  PencilLineIcon,
  PlusIcon,
  RefreshCwIcon,
  ServerCogIcon,
  Trash2Icon,
} from "lucide-react";
import { useId } from "react";
import { describeChange } from "@/core/change-words.ts";
import type { ConfigChange, ConfigSource } from "@/core/types.ts";
import { send, useAction } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { ExpandableRow } from "@/web/components/expandable-row.tsx";
import { List } from "@/web/components/list.tsx";
import { EmptyState, ProblemNote } from "@/web/components/notes.tsx";
import { OperationProgress } from "@/web/components/operation-progress.tsx";
import {
  AppsOutdatedNote,
  NoneLoaded,
} from "@/web/components/outdated-note.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { Card, SectionCard } from "@/web/components/section-card.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { useDen, useRunningOperation } from "@/web/live.ts";
import { useAppsOutdated } from "@/web/problems.ts";
import { parseDiff } from "@/web/diff.ts";
import { formatSchedule, formatTime } from "@/web/format.ts";
import { DiffView } from "@/web/components/diff-view.tsx";

/** What gets removed comes first, because nobody should have to look for it. */
const kinds = ["remove", "machine", "add", "change"] as const;

const looks = {
  remove: {
    icon: Trash2Icon,
    tone: "text-destructive",
    fate: "Will be removed",
    heading: "Removes",
    result: "removed",
  },
  machine: {
    icon: ServerCogIcon,
    tone: "text-muted-foreground",
    fate: undefined,
    heading: "On the machine itself",
    result: "on the machine itself",
  },
  add: {
    icon: PlusIcon,
    tone: "text-primary",
    fate: "Will be added",
    heading: "Adds",
    result: "added",
  },
  change: {
    icon: PencilLineIcon,
    tone: "text-muted-foreground",
    fate: "Will be changed",
    heading: "Changes",
    result: "changed",
  },
};

export default function ConfigScreen() {
  const sources = useDen("configSources");
  // The ones with something to do come first. Otherwise they keep the order of the den.
  const urgency = ({ problem, changes, open, trial }: ConfigSource) =>
    problem || trial ? 0 : changes.length > 0 || open ? 1 : 2;
  return (
    <>
      <PageHeader title="Config changes" />
      {!sources && <CardSkeleton cards={1} />}
      {sources?.length === 0 && (
        <NoneLoaded what="config changes">
          <Card>
            <EmptyState
              icon={<GitCompareArrowsIcon />}
              title="No config from Git"
            />
          </Card>
        </NoneLoaded>
      )}
      {sources && sources.length > 0 && <AppsOutdatedNote className="mb-3" />}
      <div className="flex flex-col gap-4">
        {sources
          ?.toSorted((a, b) => urgency(a) - urgency(b))
          .map((source) => (
            <Source key={source.id} source={source} />
          ))}
      </div>
    </>
  );
}

function Source({ source }: { source: ConfigSource }) {
  const { id, name, commit, changes, problem, open, checkedAt } = source;
  const { trial } = source;
  const operation = useRunningOperation(id);
  const lastOne = useDen("operations")?.find(
    ({ target }) => target.kind === "config" && target.id === id,
  );
  const check = useAction("/api/config/check");
  const keep = useAction("/api/config/keep");
  const isUnreachable = useAppsOutdated() !== undefined;
  const disabled = operation !== undefined || check.pending || isUnreachable;
  const sorted = kinds.flatMap((kind) =>
    changes.filter((change) => change.kind === kind),
  );
  // The changes can be incomplete then, so nobody could agree to them.
  const canApply = changes.some((one) => !one.isOnlyShown) && !problem;

  return (
    <SectionCard
      title={name}
      padded={false}
      description={
        commit && (
          <span className="line-clamp-3 [overflow-wrap:anywhere]">
            <span className="sr-only">Newest commit: </span>
            <code className="font-mono text-xs">
              {commit.id.slice(0, 7)}
            </code>{" "}
            {commit.message.split("\n", 1)[0]}
          </span>
        )
      }
    >
      <div className="flex flex-col gap-3 py-3">
        {trial && (
          <ProblemNote
            title={trial.titles.join(", ")}
            action={
              <Button
                size="sm"
                // An operation that still runs is the one that waits for this.
                disabled={keep.pending || isUnreachable}
                focusableWhenDisabled
                onClick={() => keep.run({ id })}
              >
                {keep.pending ? <Spinner /> : <CheckIcon />}
                Keep changes
              </Button>
            }
          >
            Sign in over SSH in a new window, then keep the changes. Otherwise
            they're undone at {formatTime(trial.until)}.
          </ProblemNote>
        )}
        {problem && <ProblemNote>{problem}</ProblemNote>}
        {!operation && lastOne?.problem && changes.length > 0 && (
          <ProblemNote title={describeChange(lastOne)}>
            {lastOne.problem}
          </ProblemNote>
        )}
        {open && (
          <ProblemNote title="Needs you">
            {open.length === 1 ? (
              open[0]
            ) : (
              <ul className="flex flex-col gap-1">
                {open.map((text) => (
                  <li key={text}>{text}</li>
                ))}
              </ul>
            )}
          </ProblemNote>
        )}
        {changes.some((one) => one.isOnlyShown) && (
          <ProblemNote level="info">
            SnakeDen only shows how Debian differs here. Change the machine, or
            change machine.toml.
          </ProblemNote>
        )}
        {operation && <OperationProgress operation={operation} />}
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
          <p role="status" className="min-w-0 grow">
            {changes.length > 0 ? (
              <span className="font-medium">{summary(changes)}</span>
            ) : (
              !problem && (
                <span className="inline-flex items-center gap-2 font-medium">
                  <CircleCheckIcon
                    aria-hidden
                    className="size-4 text-primary"
                  />
                  Nothing to apply
                </span>
              )
            )}
            {checkedAt && (
              <span className="block text-muted-foreground">
                Checked <RelativeTime at={checkedAt} />
              </span>
            )}
          </p>
          <div className="flex grow flex-wrap gap-2 *:grow sm:grow-0 sm:*:grow-0">
            <Button
              variant="outline"
              disabled={disabled}
              focusableWhenDisabled
              onClick={() => check.run({ id })}
              aria-label={`Check for changes in ${name}`}
            >
              {check.pending ? <Spinner /> : <RefreshCwIcon />}
              Check for changes
            </Button>
            {canApply && (
              <Button
                disabled={disabled}
                focusableWhenDisabled
                onClick={() => askToApply(source)}
                aria-label={`Apply changes from ${name}`}
              >
                <CheckIcon />
                Apply changes
              </Button>
            )}
          </div>
        </div>
      </div>
      {changes.length > 0 && (
        <div className="border-t">
          <List label={`Changes in ${name}`}>
            {sorted.map((change) => (
              <Change
                key={change.id}
                change={change}
                startsOpen={changes.length === 1}
              />
            ))}
          </List>
        </div>
      )}
    </SectionCard>
  );
}

function Change({
  change: { kind, title, diff, problem, details, warning },
  startsOpen,
}: {
  change: ConfigChange;
  startsOpen: boolean;
}) {
  const { icon: Icon, tone, fate } = looks[kind];
  const lines = parseDiff(diff ?? "");
  const added = lines.filter((line) => line.kind === "add").length;
  const removed = lines.filter((line) => line.kind === "remove").length;
  const removes = kind === "remove";
  const icon = <Icon aria-hidden className={cn("size-4 shrink-0", tone)} />;
  const detail = (
    <span className={cn(removes && "font-medium text-destructive")}>
      {fate}
      {details?.map((line, index) => (
        <span key={index} className="block">
          {/^(Every|On) /.test(line) ? formatSchedule(line) : line}
        </span>
      ))}
      {warning && <span className="block text-foreground">{warning}</span>}
      {problem && (
        <span className="block font-medium text-warning">{problem}</span>
      )}
    </span>
  );
  const look = cn(
    removes &&
      "relative isolate before:pointer-events-none before:absolute before:-inset-x-2 before:inset-y-1 before:-z-20 before:rounded-r-lg before:border-l-2 before:border-l-destructive before:bg-destructive-surface/35",
  );

  if (lines.length === 0) {
    return (
      <li className={cn("flex min-h-14 items-center gap-3 px-0 py-2.5", look)}>
        {icon}
        <div className="min-w-0 [overflow-wrap:anywhere]">
          <p className="font-medium">{title}</p>
          <p className="text-muted-foreground">{detail}</p>
        </div>
      </li>
    );
  }
  return (
    <ExpandableRow
      icon={icon}
      title={title}
      detail={detail}
      className={look}
      startsOpen={startsOpen}
      trailing={
        <span className="flex gap-2 font-mono text-xs">
          {added > 0 && (
            <span className="text-primary">
              <span aria-hidden>+{added}</span>
              <span className="sr-only">{countLines(added)} added</span>
            </span>
          )}
          {removed > 0 && (
            <span className="text-destructive">
              <span aria-hidden>−{removed}</span>
              <span className="sr-only">{countLines(removed)} removed</span>
            </span>
          )}
        </span>
      }
    >
      <div className="pt-1 pb-4">
        <DiffView lines={lines} />
      </div>
    </ExpandableRow>
  );
}

/** "3 changes: 1 removed, 2 added" */
function summary(changes: ConfigChange[]): string {
  const parts = kinds.flatMap((kind) => {
    const count = changes.filter((change) => change.kind === kind).length;
    return count > 0 ? `${count} ${looks[kind].result}` : [];
  });
  return `${changes.length} ${changes.length === 1 ? "change" : "changes"}: ${parts.join(", ")}`;
}

function askToApply({ id, name, commit, ...source }: ConfigSource) {
  const changes = source.changes.filter((one) => !one.isOnlyShown);
  confirm({
    title:
      changes.length === 1
        ? `Apply 1 change from ${name}?`
        : `Apply ${changes.length} changes from ${name}?`,
    details: <Agreement changes={changes} />,
    action: "Apply changes",
    destructive: changes.some(({ kind }) => kind === "remove"),
    run: () =>
      send("/api/config/apply", {
        id,
        commit: commit?.id,
        seen: changes.map(({ id, kind }) => ({ id, kind })),
      }),
  });
}

/** What the person agrees to, by name. */
function Agreement({ changes }: { changes: ConfigChange[] }) {
  return (
    <div className="flex flex-col gap-3">
      {kinds.map((kind) => {
        const own = changes.filter((change) => change.kind === kind);
        return (
          own.length > 0 && (
            <AgreementGroup key={kind} kind={kind} changes={own} />
          )
        );
      })}
      <p className="text-muted-foreground empty:hidden">
        {[
          changes.some(({ kind }) => kind === "change") &&
            "Apps that change restart.",
          changes.some(({ kind }) => kind === "remove") &&
            "The data of removed apps stays on the machine.",
        ]
          .filter(Boolean)
          .join(" ")}
      </p>
    </div>
  );
}

function AgreementGroup({
  kind,
  changes,
}: {
  kind: ConfigChange["kind"];
  changes: Pick<ConfigChange, "title" | "warning">[];
}) {
  const { icon: Icon, tone, heading } = looks[kind];
  const id = useId();
  return (
    <div
      className={cn(
        "flex gap-2.5",
        kind === "remove" && "rounded-xl bg-destructive-surface px-3 py-2.5",
      )}
    >
      <Icon aria-hidden className={cn("mt-0.5 size-4 shrink-0", tone)} />
      <div className="min-w-0">
        <p
          id={id}
          className={cn(
            kind === "remove"
              ? "font-semibold text-destructive"
              : "text-muted-foreground",
          )}
        >
          {heading}
        </p>
        <ul aria-labelledby={id} className="font-medium">
          {changes.map(({ title, warning }, index) => (
            <li key={index} className="[overflow-wrap:anywhere]">
              {title}
              {warning && (
                <span className="block font-normal text-muted-foreground">
                  {warning}
                </span>
              )}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

const countLines = (count: number) =>
  `${count} ${count === 1 ? "line" : "lines"}`;
