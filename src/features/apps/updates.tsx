import { cn } from "cn";
import { ArrowRightIcon, ArrowUpRightIcon } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { Problem } from "@/core/drivers.ts";
import type { App, AppUpdate, OtherChanges } from "@/core/types.ts";
import { load } from "@/web/api.ts";
import { DiffView } from "@/web/components/diff-view.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button, buttonVariants } from "@/web/components/ui/button.tsx";
import { parseDiff } from "@/web/diff.ts";
import { settingsWords, useAppChange } from "./actions.ts";
import { otherChangesText } from "./describe.ts";
import { AllowButton } from "./undo.tsx";

/** The old and the new version, for example "10.11.4 → 10.11.5". */
export function Versions({ update }: { update: AppUpdate }) {
  if (update.settings) return "New settings aren't in use yet";
  // Services that share an image move together, and one line says it for all of them.
  const steps = Map.groupBy(update.changes, ({ from, to }) => `${from} ${to}`);
  return (
    <span className="flex flex-wrap items-center gap-x-3 [overflow-wrap:anywhere]">
      {[...steps].map(([key, same]) => (
        <span
          key={key}
          className="inline-flex max-w-full min-w-0 flex-wrap items-center gap-x-1.5"
        >
          {steps.size > 1 && (
            <span>{same.map(({ service }) => service).join(", ")}</span>
          )}
          <Version name={same[0]!.from} />
          <ArrowRightIcon
            role="img"
            aria-label="to"
            aria-hidden={undefined}
            className="size-3.5 shrink-0"
          />
          <Version name={same[0]!.to} />
        </span>
      ))}
      {update.major && <span className="font-medium">Major version</span>}
    </span>
  );
}

/** On one line, because a version such as "32-apache" is hard to read in two pieces. */
function Version({ name }: { name: string }) {
  return (
    <span title={name} className="max-w-full truncate">
      {name}
    </span>
  );
}

/** Everything about the versions that wait for an app. */
export function UpdatesCard({ app }: { app: App }) {
  const updates = (app.updates ?? []).filter(({ settings }) => !settings);
  if (updates.length === 0) return null;
  return (
    <SectionCard
      title={updates.length === 1 ? "New version" : "New versions"}
      padded={false}
    >
      {app.otherChanges && <OtherChangesNote changes={app.otherChanges} />}
      <ul className="divide-y divide-border/70">
        {updates.map((update) => (
          <UpdateItem
            key={update.id}
            app={app}
            update={update}
            // The button at the top of the page is enough for what comes next.
            hasButton={(app.updates ?? []).length > 1}
          />
        ))}
      </ul>
    </SectionCard>
  );
}

/** Versions that came into Git in another way after someone went back from them, so no proposal shows them. */
export function BlockedCard({ app }: { app: App }) {
  const { blocked = [] } = app;
  if (blocked.length === 0) return null;
  const versions = new Set(blocked.map(({ version }) => version));
  return (
    <SectionCard title="Version on hold">
      <div className="flex flex-col items-start gap-3">
        <p className="[overflow-wrap:anywhere]">
          {versions.size === 1
            ? [...versions]
            : blocked
                .map(({ service, version }) => `${service} ${version}`)
                .join(", ")}
        </p>
        <ProblemNote level="info" className="w-full">
          You went back from this version.
        </ProblemNote>
        <AllowButton app={app} version={{ blocked }} />
      </div>
    </SectionCard>
  );
}

/** Settings that Git has and the app doesn't use, because its start failed or was cut off. */
export function UnfinishedSettings({ app }: { app: App }) {
  const { change, operation, disabled } = useAppChange(app);
  const update = app.updates?.find(({ settings }) => settings);
  if (!update || operation) return null;
  return (
    <ProblemNote
      action={
        <Button
          size="sm"
          variant="outline"
          disabled={disabled}
          focusableWhenDisabled
          onClick={() => change("update", update)}
        >
          {settingsWords.label}
        </Button>
      }
    >
      {app.name} isn't using its new settings yet.
    </ProblemNote>
  );
}

/** An update always installs the newest state of the files, so this is part of what a person agrees to. */
export function OtherChangesNote({
  changes: { files },
  className = "px-4 pt-1 pb-3",
}: {
  changes: OtherChanges;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const lines = files.flatMap(({ path, diff }) =>
    diff === undefined
      ? []
      : [{ kind: "file" as const, text: path }, ...parseDiff(diff)],
  );
  return (
    <div className={cn("flex flex-col items-start gap-3", className)}>
      <ProblemNote level="info" className="w-full">
        {otherChangesText}
      </ProblemNote>
      {files
        .filter(({ diff }) => diff === undefined)
        .map(({ path, url }) => (
          <OutsideLink key={path} href={url}>
            Open {path.split("/").at(-1)} on {hostOf(url)}
          </OutsideLink>
        ))}
      {lines.length > 0 && (
        <Button
          size="sm"
          variant="outline"
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          {open ? "Hide other changes" : "Show other changes"}
        </Button>
      )}
      {open && (
        <div className="w-full">
          <DiffView lines={lines} />
        </div>
      )}
    </div>
  );
}

const hostOf = (url: string) => URL.parse(url)?.hostname ?? "the web";

function OutsideLink({
  href,
  children,
}: {
  href: string;
  children: ReactNode;
}) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className={buttonVariants({ variant: "ghost", size: "sm" })}
    >
      {children}
      <ArrowUpRightIcon aria-hidden />
      <span className="sr-only"> (opens in a new tab)</span>
    </a>
  );
}

function UpdateItem({
  app,
  update,
  hasButton,
}: {
  app: App;
  update: AppUpdate;
  hasButton: boolean;
}) {
  const { change, disabled } = useAppChange(app);
  const [open, setOpen] = useState(false);
  const { changes, major, accepted, problem, waiting, blocked, hasNotes, url } =
    update;
  const to = changes.map((one) => one.to).join(", ");
  return (
    <li className="flex flex-col gap-3 px-4 py-3">
      <Versions update={update} />
      {accepted ? (
        <ProblemNote>
          Git has this version, but {app.name} doesn't run it yet.
        </ProblemNote>
      ) : problem ? (
        <ProblemNote level={waiting || blocked ? "info" : "warning"}>
          {problem}
        </ProblemNote>
      ) : (
        major && (
          <p className="text-muted-foreground">
            It can change how {app.name} works.
            {hasNotes && " Read the release notes first."}
          </p>
        )
      )}
      <div className="flex flex-wrap gap-2">
        {blocked && <AllowButton app={app} version={{ update: update.id }} />}
        {hasButton && !blocked && app.actions.includes("update") && (
          <Button
            size="sm"
            variant="outline"
            disabled={disabled || problem !== undefined}
            focusableWhenDisabled
            aria-label={`Update to ${to}`}
            onClick={() => change("update", update)}
          >
            Update
          </Button>
        )}
        {hasNotes && (
          <Button
            size="sm"
            variant="outline"
            aria-expanded={open}
            onClick={() => setOpen(!open)}
          >
            {open ? "Hide release notes" : "Show release notes"}
          </Button>
        )}
        <OutsideLink href={url}>Open on {hostOf(url)}</OutsideLink>
      </div>
      {open && <ReleaseNotes key={update.commit} app={app} update={update} />}
    </li>
  );
}

/** They come from outside, so they are only ever shown as text. */
export function ReleaseNotes({
  app,
  update,
}: {
  app: Pick<App, "id">;
  update: Pick<AppUpdate, "id">;
}) {
  const [notes, setNotes] = useState<string>();
  const [problem, setProblem] = useState<string>();
  useEffect(() => {
    const leaving = new AbortController();
    load<{ notes: string }>(
      `/api/apps/notes?${new URLSearchParams({ id: app.id, update: update.id })}`,
      leaving.signal,
    )
      .then((reply) => setNotes(reply.notes))
      .catch((error: unknown) => {
        if (leaving.signal.aborted) return;
        if (!(error instanceof Problem)) throw error;
        setProblem(error.message);
      });
    return () => leaving.abort();
  }, [app.id, update.id]);

  if (problem) return <ProblemNote>{problem}</ProblemNote>;
  if (notes === undefined) {
    return (
      <p
        role="status"
        className="flex items-center gap-2 text-muted-foreground"
      >
        <Spinner />
        Loading
      </p>
    );
  }
  return (
    <p className="leading-relaxed [overflow-wrap:anywhere] whitespace-pre-wrap">
      {notes}
    </p>
  );
}
