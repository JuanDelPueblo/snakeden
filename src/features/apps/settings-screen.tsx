import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useParams } from "wouter";
import { Problem } from "@/core/drivers.ts";
import type { App, Operation } from "@/core/types.ts";
import { load, send } from "@/web/api.ts";
import { joinNames } from "@/web/apps.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import {
  AppsOutdatedNote,
  NoneLoaded,
} from "@/web/components/outdated-note.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { Card } from "@/web/components/section-card.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { useDen, useRunningOperation } from "@/web/live.ts";
import { leaveTo, useLeaveQuestion } from "@/web/navigation.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";
import { appPath } from "@/web/paths.ts";
import { useAppsOutdated } from "@/web/problems.ts";
import type { Mistake } from "./compose-check.ts";
import {
  type Draft,
  isChanged,
  openDraft,
  rebase,
  textOf,
  toForm,
  toText,
  withText,
} from "./draft.ts";
import { fileName, reviewOf } from "./review.ts";
import type { SettingsFile } from "./settings-api.ts";
import { ChangesCard, changesId } from "./settings-changes.tsx";
import { SettingsForm } from "./settings-form.tsx";
import { UnfinishedSettings } from "./updates.tsx";
import { goToLine, WholeFile } from "./whole-file.tsx";

export default function SettingsScreen() {
  const { machine, name } = useParams<{ machine: string; name: string }>();
  const id = `${machine}/${name}`;
  const apps = useDen("apps");
  const outdated = useAppsOutdated();
  const now = apps?.find((one) => one.id === id);
  // What someone types must not go away because the app does for a moment.
  const [last, setLast] = useState(now);
  if (now && now !== last) setLast(now);
  const app = now ?? (last?.id === id ? last : undefined);

  if (app) return <SettingsPage key={id} app={app} />;
  if (apps && !outdated) {
    return (
      <NotFoundScreen
        title="App not found"
        back={{ href: "/apps", label: "Go to Apps" }}
      />
    );
  }
  return (
    <>
      <PageHeader title="Settings" back={{ href: "/apps", label: "Apps" }} />
      {outdated ? (
        <NoneLoaded what="this app">{null}</NoneLoaded>
      ) : (
        <CardSkeleton />
      )}
    </>
  );
}

function SettingsPage({ app }: { app: App }) {
  const files = useDrafts(app.id);
  return (
    <>
      <PageHeader
        title={`Settings of ${app.name}`}
        back={{ href: appPath(app.id), label: app.name }}
      />
      <AppsOutdatedNote className="mb-4" />
      {files.drafts ? (
        <Editor app={app} {...files} drafts={files.drafts} />
      ) : files.problem ? (
        <LoadProblem problem={files.problem} onTryAgain={files.reload} />
      ) : (
        <CardSkeleton />
      )}
    </>
  );
}

function LoadProblem({
  problem,
  onTryAgain,
}: {
  problem: string;
  onTryAgain: () => void;
}) {
  return (
    <ProblemNote
      title="Couldn't load the settings"
      action={
        <Button size="sm" variant="outline" onClick={onTryAgain}>
          Try again
        </Button>
      }
    >
      {problem}
    </ProblemNote>
  );
}

/** The files as Git has them, and what the person has made of them. */
function useDrafts(appId: string) {
  const [drafts, setDrafts] = useState<Draft[]>();
  /** Files that somebody else has changed since, by their name. */
  const [newer, setNewer] = useState<Record<string, SettingsFile>>({});
  const [problem, setProblem] = useState<string>();
  /** Until then nobody knows whether what was typed is in Git by now. */
  const [isLoading, setLoading] = useState(true);
  const latest = useRef(drafts);
  latest.current = drafts;

  const reload = useCallback(async () => {
    setProblem(undefined);
    setLoading(true);
    try {
      const { files } = await load<{ files: SettingsFile[] }>(
        `/api/apps/settings?${new URLSearchParams({ id: appId })}`,
      );
      const conflicts: Record<string, SettingsFile> = {};
      setDrafts(
        files.map((file) => {
          const mine = latest.current?.find(
            ({ git }) => git.file === file.file,
          );
          if (!mine) return openDraft(file);
          const isMineGone = !isChanged(mine) || textOf(mine) === file.text;
          if (isMineGone) {
            const next = openDraft(file);
            return (mine.edit.by === "text" && toText(next)) || next;
          }
          if (file.version !== mine.git.version) conflicts[file.file] = file;
          return mine;
        }),
      );
      setNewer(conflicts);
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      setProblem(error.message);
    } finally {
      setLoading(false);
    }
  }, [appId]);
  useEffect(() => void reload(), [reload]);

  const change = (draft: Draft) => {
    setDrafts((all) =>
      all?.map((one) => (one.git.file === draft.git.file ? draft : one)),
    );
    setNewer(({ [draft.git.file]: known, ...others }) =>
      known && known.version !== draft.git.version
        ? { ...others, [draft.git.file]: known }
        : others,
    );
  };
  return { drafts, newer, problem, isLoading, reload, change };
}

function Editor({
  app,
  drafts,
  newer,
  problem: loadProblem,
  isLoading,
  reload,
  change,
}: Omit<ReturnType<typeof useDrafts>, "drafts"> & {
  app: App;
  drafts: Draft[];
}) {
  const machine = useDen("machines")?.find(({ id }) => id === app.machineId);
  const isOutdated = useAppsOutdated() !== undefined;
  const settled = useDeferredValue(drafts);
  const review = useMemo(() => reviewOf(settled), [settled]);
  const isDirty = drafts.some(isChanged);
  const running = useRunningOperation(app.id);
  const { problem, isSaving, save } = useSaving({
    app,
    drafts,
    running,
    isDirty,
    reload,
  });
  const fields = useRef(new Map<string, HTMLTextAreaElement>());
  const isBusy = running !== undefined || isSaving || isLoading;
  const above = appPath(app.id);

  useLeaveQuestion(isDirty && !isBusy, above, (leave) =>
    confirm({
      title: "Discard your changes?",
      action: "Discard changes",
      destructive: true,
      run: async () => leave(),
    }),
  );

  const hasConflict = Object.keys(newer).length > 0;
  const blocked = isOutdated
    ? "Nothing can be saved until the apps can be loaded again."
    : app.state === "unknown"
      ? `${machine?.online === false ? `${machine.name} is offline` : `The state of ${app.name} isn't known`}, so nothing can be saved now.`
      : hasConflict
        ? "Decide first what happens with your changes."
        : isSaving || isLoading
          ? "One moment"
          : undefined;

  function trySave() {
    const { exposed } = review;
    if (exposed.length === 0) return void save().catch(() => {});
    confirm({
      title: `Save ${joinNames(exposed)} where everyone with access to Git can read ${exposed.length === 1 ? "it" : "them"}?`,
      description: "It stays in the history of Git, also after a later change.",
      action: "Save and update app",
      run: save,
    });
  }

  function goToMistake({ file, line = 1 }: Mistake) {
    const draft = drafts.find(({ git }) => git.file === file)!;
    const asText = draft.edit.by === "form" && toText(draft);
    if (asText) change(asText);
    // The text has to be on the page first.
    setTimeout(() => {
      const field = fields.current.get(file);
      if (field) goToLine(field, line);
    });
  }

  return (
    <div className="flex flex-col gap-4">
      <UnfinishedSettings app={app} />
      {loadProblem && <LoadProblem problem={loadProblem} onTryAgain={reload} />}
      <fieldset disabled={isBusy} className="contents">
        {drafts.map((draft) => {
          const { git } = draft;
          return (
            <FileEditor
              key={git.file}
              app={app}
              machine={machine?.name ?? app.machineId}
              draft={draft}
              newer={newer[git.file]}
              isSingle={drafts.length === 1}
              onChange={change}
              fields={fields.current}
            />
          );
        })}
      </fieldset>
      {isDirty && !isBusy && <ReviewBar />}
      <ChangesCard
        app={app}
        review={review}
        operation={running}
        problem={problem}
        blocked={blocked}
        onSave={trySave}
        onGoToMistake={goToMistake}
      />
    </div>
  );
}

/** Sends the changes, follows them to their end, and leaves the page when they have arrived. */
function useSaving({
  app,
  drafts,
  running,
  isDirty,
  reload,
}: {
  app: App;
  drafts: Draft[];
  running?: Operation;
  isDirty: boolean;
  reload: () => Promise<void>;
}) {
  const [refusal, setRefusal] = useState<string>();
  const [isSending, setSending] = useState(false);
  /** The change that was started here, or that this page saw running. */
  const [watched, setWatched] = useState<{ id: string; isMine: boolean }>();
  if (running?.action === "settings" && running.id !== watched?.id) {
    setWatched({ id: running.id, isMine: false });
  }
  const operation = useDen("operations")?.find(({ id }) => id === watched?.id);
  const status = operation?.status;

  const onEnd = useRef(() => {});
  onEnd.current = () => {
    if (status === "succeeded" && (watched?.isMine || !isDirty)) {
      leaveTo(appPath(app.id));
    } else void reload();
  };
  const isOver = status !== undefined && status !== "running";
  // Only the end itself counts, not what is typed after it.
  useEffect(() => {
    if (isOver) onEnd.current();
  }, [isOver, watched?.id]);

  async function save() {
    setRefusal(undefined);
    setSending(true);
    try {
      const { id } = await send<Operation>("/api/apps/settings", {
        id: app.id,
        files: drafts.filter(isChanged).map((draft) => ({
          file: draft.git.file,
          seen: draft.git.version,
          text: textOf(draft),
        })),
        otherChanges: app.settingsInGit?.otherChanges?.id,
      });
      setWatched({ id, isMine: true });
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      setRefusal(error.message);
      // Somebody else may have changed the file. Then the page can say what to do.
      if (error.status === 409) await reload();
      throw error;
    } finally {
      setSending(false);
    }
  }

  return {
    problem: refusal ?? (isOver ? operation?.problem : undefined),
    // The den may not have told yet that it runs. After a success, the page is about to be left.
    isSaving:
      isSending ||
      (watched !== undefined && !isOver) ||
      (watched?.isMine === true && status === "succeeded"),
    save,
  };
}

function FileEditor({
  app,
  machine,
  draft,
  newer,
  isSingle,
  onChange,
  fields,
}: {
  app: App;
  machine: string;
  draft: Draft;
  newer?: SettingsFile;
  isSingle: boolean;
  onChange: (draft: Draft) => void;
  fields: Map<string, HTMLTextAreaElement>;
}) {
  const { git, edit } = draft;
  const name = fileName(git.path);
  const [isUnreadable, setUnreadable] = useState(false);
  const canBeForm = useMemo(() => openDraft(git).edit.by === "form", [git]);

  if (git.others.length > 0) {
    return (
      <ProblemNote level="info">
        {joinNames(git.others)} {git.others.length === 1 ? "uses" : "use"}{" "}
        {name} too, so it can't be changed here.
      </ProblemNote>
    );
  }
  function toggle() {
    const next = edit.by === "form" ? toText(draft) : toForm(draft);
    // Fields that are marked as wrong can't become text, and would get lost.
    setUnreadable(next === undefined);
    if (next) onChange(next);
  }
  return (
    <section aria-label={name} className="flex flex-col gap-4">
      <div className="flex min-h-8 flex-wrap items-center justify-between gap-x-4 gap-y-2">
        {isSingle && edit.by === "form" ? (
          <p className="min-w-0 text-muted-foreground">
            What people usually change. Everything else is in the whole file.
          </p>
        ) : (
          <h2 className="min-w-0 font-medium [overflow-wrap:anywhere]">
            {git.path}
          </h2>
        )}
        {(canBeForm || edit.by === "form") && (
          <Button
            size="sm"
            variant="outline"
            onClick={toggle}
            aria-label={
              isSingle
                ? undefined
                : `${edit.by === "form" ? "Show whole file" : "Show form"} for ${name}`
            }
          >
            {edit.by === "form" ? "Show whole file" : "Show form"}
          </Button>
        )}
      </div>
      {newer && (
        <ProblemNote
          title={`${name} has changed in Git since you opened it`}
          action={
            <div className="flex flex-wrap gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() => onChange(rebase(draft, newer))}
              >
                Keep my changes
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => onChange(openDraft(newer))}
              >
                Discard my changes
              </Button>
            </div>
          }
        >
          {edit.by === "form"
            ? "Your changes can be put on top of the new file."
            : "Your text takes back what changed there. Look at the comparison below before you save."}
        </ProblemNote>
      )}
      {isUnreadable && (
        <ProblemNote>
          {edit.by === "form"
            ? "The whole file can't show these settings yet. Correct them first."
            : "This text can't be shown as a form. Correct it first."}
        </ProblemNote>
      )}
      {edit.by === "form" ? (
        <SettingsForm
          app={app}
          isOnlyFile={isSingle}
          machine={machine}
          draft={draft}
          onChange={onChange}
          onShowText={toggle}
        />
      ) : (
        <>
          {!canBeForm && (
            <p className="text-muted-foreground">
              This file is written in a way that the form can't change, so here
              is all of it.
            </p>
          )}
          <WholeFile
            label={`Text of ${name}`}
            text={edit.text}
            onChange={(text) => {
              setUnreadable(false);
              onChange(withText(draft, text));
            }}
            field={(element) => {
              if (element) fields.set(git.file, element);
              else fields.delete(git.file);
            }}
          />
        </>
      )}
    </section>
  );
}

/** Leads to what would change, which can be far below the field that was just edited. */
function ReviewBar() {
  const [isBelow, setBelow] = useState(false);
  useEffect(() => {
    const card = document.getElementById(changesId);
    if (!card) return;
    const observer = new IntersectionObserver(
      ([entry]) =>
        setBelow(!entry!.isIntersecting && entry!.boundingClientRect.top > 0),
      { rootMargin: "0px 0px -160px" },
    );
    observer.observe(card);
    return () => observer.disconnect();
  }, []);
  if (!isBelow) return null;
  return (
    <Card className="sticky bottom-[calc(var(--bottom-bar)+0.75rem)] z-20 shadow-lg">
      <div className="flex items-center justify-between gap-4 py-2 pr-2 pl-4">
        <span className="font-medium">Not saved yet</span>
        <Button
          onClick={() => {
            const card = document.getElementById(changesId);
            const isCalm = matchMedia("(prefers-reduced-motion: reduce)");
            card?.scrollIntoView({
              behavior: isCalm.matches ? "auto" : "smooth",
            });
            // The button goes away, and the keyboard would lose its place.
            if (card) card.tabIndex = -1;
            card?.focus({ preventScroll: true });
          }}
        >
          Review changes
        </Button>
      </div>
    </Card>
  );
}
