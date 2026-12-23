import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useParams } from "wouter";
import { accessOf } from "@/config/access.ts";
import { Problem } from "@/core/drivers.ts";
import type { App, Operation } from "@/core/types.ts";
import { load, send } from "@/web/api.ts";
import { joinNames } from "@/web/apps.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { ExpandableRow } from "@/web/components/expandable-row.tsx";
import { List } from "@/web/components/list.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import {
  AppsOutdatedNote,
  NoneLoaded,
} from "@/web/components/outdated-note.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { Card, SectionCard } from "@/web/components/section-card.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { readLive, useDen, useRunningOperation } from "@/web/live.ts";
import { leaveTo, useLeaveQuestion } from "@/web/navigation.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";
import { appPath, appSettingsPath } from "@/web/paths.ts";
import { findSilent, useAppsOutdated } from "@/web/problems.ts";
import type { AccessInfo } from "./access.ts";
import { AccessCard } from "./access-card.tsx";
import type { Mistake } from "./compose-check.ts";
import {
  type Draft,
  isChanged,
  openDraft,
  rebase,
  takesBack,
  textOf,
  toForm,
  toText,
  withText,
} from "./draft.ts";
import { fileName, reviewOf } from "./review.ts";
import {
  filledSecrets,
  type SecretDraft,
  secretProblems,
  SecretsCard,
} from "./secrets-card.tsx";
import type { AppSettings, SettingsFile } from "./settings-api.ts";
import { ChangesCard, changesId } from "./settings-changes.tsx";
import { isCompose } from "./settings-files.ts";
import { SettingsForm } from "./settings-form.tsx";
import { UnfinishedSettings } from "./updates.tsx";
import { goToLine, WholeFile } from "./whole-file.tsx";

export default function SettingsScreen() {
  const { machine, name } = useParams<{ machine: string; name: string }>();
  const id = `${machine}/${name}`;
  const apps = useDen("apps");
  const isSilent = findSilent(useDen("connections")).some(
    (one) => one.id === `agent:${machine}`,
  );
  const outdated = useAppsOutdated() !== undefined || isSilent;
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
        title={`${app.name} settings`}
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

/** What someone was typing when the session ended, until they have logged in again. */
let kept: { appId: string; drafts: Draft[] } | undefined;

/** The files as Git has them, and what the person has made of them. */
function useDrafts(appId: string) {
  const [drafts, setDrafts] = useState(() =>
    kept?.appId === appId ? kept.drafts : undefined,
  );
  /** Files that somebody else has changed since, by their name. */
  const [newer, setNewer] = useState<Record<string, SettingsFile>>({});
  const [problem, setProblem] = useState<string>();
  /** The names of the secrets. Undefined when they can't be changed here. */
  const [secrets, setSecrets] = useState<string[]>();
  const [secretsVersion, setSecretsVersion] = useState<string>();
  const [access, setAccess] = useState<AccessInfo>();
  /** Until then nobody knows whether what was typed is in Git by now. */
  const [isLoading, setLoading] = useState(true);
  const latest = useRef(drafts);
  latest.current = drafts;

  /** Answers whether Git has everything that the person has changed. */
  const reload = useCallback(async () => {
    setProblem(undefined);
    setLoading(true);
    try {
      const { files, secrets, secretsVersion, access } =
        await load<AppSettings>(
          `/api/apps/settings?${new URLSearchParams({ id: appId })}`,
        );
      const conflicts: Record<string, SettingsFile> = {};
      const next = files.map((file) => {
        const mine = latest.current?.find(({ git }) => git.file === file.file);
        if (!mine) return openDraft(file);
        const isMineGone = !isChanged(mine) || textOf(mine) === file.text;
        if (isMineGone) {
          const fresh = openDraft(file);
          return (mine.edit.by === "text" && toText(fresh)) || fresh;
        }
        if (file.version !== mine.git.version) conflicts[file.file] = file;
        return mine;
      });
      setDrafts(next);
      setSecrets(secrets);
      setSecretsVersion(secretsVersion);
      setAccess(access);
      setNewer(conflicts);
      return !next.some(isChanged);
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      setProblem(error.message);
      return false;
    } finally {
      setLoading(false);
    }
  }, [appId]);
  useEffect(() => void reload(), [reload]);
  useEffect(() => {
    kept = undefined;
    return () => {
      const { current } = latest;
      if (readLive().session === "out" && current?.some(isChanged)) {
        kept = { appId, drafts: current };
      }
    };
  }, [appId]);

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
  return {
    ...{ drafts, newer, problem, secrets, secretsVersion, access },
    ...{ isLoading, reload, change },
  };
}

function Editor({
  app,
  drafts,
  newer,
  problem: loadProblem,
  secrets,
  secretsVersion,
  access,
  isLoading,
  reload,
  change: changeDraft,
}: Omit<ReturnType<typeof useDrafts>, "drafts"> & {
  app: App;
  drafts: Draft[];
}) {
  const machine = useDen("machines")?.find(({ id }) => id === app.machineId);
  const isOutdated = useAppsOutdated() !== undefined;
  const settled = useDeferredValue(drafts);
  const [secretDrafts, setSecretDrafts] = useState<SecretDraft[]>([]);
  const newSecrets = filledSecrets(secretDrafts);
  /** The version of the secrets from before the last save. */
  const [savedOver, setSavedOver] = useState<string>();
  if (savedOver !== undefined && savedOver !== secretsVersion) {
    // Git has them now, whether or not the app works with them.
    setSavedOver(undefined);
    setSecretDrafts([]);
  }
  const fromFiles = useMemo(() => reviewOf(settled), [settled]);
  const review = {
    ...fromFiles,
    missing: [
      ...fromFiles.missing,
      ...secretProblems(secretDrafts, secrets ?? []),
    ],
    secrets: newSecrets.map(({ name }) => name),
  };
  const isDirty =
    drafts.some(isChanged) || secretDrafts.some(({ value }) => value !== "");
  const running = useRunningOperation(app.id);
  const { problem, isSaving, save, forgetRefusal } = useSaving({
    app,
    drafts,
    secrets: newSecrets,
    onSent: () => setSavedOver(secretsVersion),
    running,
    isDirty,
    reload,
  });
  /** Why something else was refused doesn't matter anymore. */
  const change = (draft: Draft) => {
    forgetRefusal();
    changeDraft(draft);
  };
  const fields = useRef(new Map<string, HTMLTextAreaElement>());
  const isBusy = running !== undefined || isSaving || isLoading;
  const above = appPath(app.id);
  const address = drafts.find(({ git }) => isAddressFile(git));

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
    ? "You can save once the apps load again."
    : app.state === "unknown"
      ? `You can save once ${machine?.online === false ? `${machine.name} is online` : `the state of ${app.name} is known`}.`
      : hasConflict
        ? "Keep or discard your changes first."
        : isSaving
          ? "Saving"
          : isLoading
            ? "Loading"
            : undefined;

  function trySave() {
    // What is on screen can be a moment older than what was typed.
    const { exposed, missing, mistakes } = reviewOf(drafts);
    const isWrong = secretProblems(secretDrafts, secrets ?? []).length > 0;
    if (isWrong || missing.length > 0 || mistakes.length > 0) return;
    const isOpening = access !== undefined && opensToEveryone(drafts, access);
    const readable = `Anyone with access to Git can read ${exposed.length === 1 ? "it" : "them"}, even after you change ${exposed.length === 1 ? "it" : "them"} later.`;
    if (isOpening) {
      return confirm({
        title: `Open ${app.name} to everyone?`,
        description: [
          `Nothing in front of ${app.name} keeps strangers out anymore. Only its own login protects it, if it has one.`,
          ...(exposed.length > 0
            ? [`This also saves ${joinNames(exposed)} to Git. ${readable}`]
            : []),
        ].join(" "),
        action: "Open to everyone",
        run: save,
      });
    }
    if (exposed.length === 0) return void save().catch(() => {});
    confirm({
      title: `Save ${joinNames(exposed)} to Git?`,
      description: readable,
      action: "Save changes",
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
        {access && address && (
          <AccessCard draft={address} info={access} onChange={change} />
        )}
        {drafts
          .filter(({ git }) => isCompose(git))
          .map((draft) => {
            const { git } = draft;
            return (
              <FileEditor
                key={git.file}
                app={app}
                machine={machine?.name ?? app.machineId}
                draft={draft}
                newer={newer[git.file]}
                isSingle={
                  drafts.filter(({ git }) => isCompose(git)).length === 1
                }
                onChange={change}
                fields={fields.current}
              />
            );
          })}
        {secrets && (
          <SecretsCard
            names={secrets}
            drafts={secretDrafts}
            onChange={(next) => {
              forgetRefusal();
              setSecretDrafts(next);
            }}
          />
        )}
        <OtherFiles
          drafts={drafts.filter(({ git }) => !isCompose(git))}
          newer={newer}
          onChange={change}
        />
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

const isAddressFile = ({ path }: SettingsFile) =>
  fileName(path) === "traefik.yaml";

/** Whether strangers get to an app that something in front of it protects now. */
function opensToEveryone(drafts: Draft[], { context }: AccessInfo): boolean {
  // Then strangers don't get to Traefik at all.
  if (context.reach === "tailscale") return false;
  const draft = drafts.find(({ git }) => isAddressFile(git));
  const after = draft && textOf(draft);
  return (
    after !== undefined &&
    accessOf(after, context) === "everyone" &&
    (accessOf(draft!.git.text, context) ?? "everyone") !== "everyone"
  );
}

/** Sends the changes, follows them to their end, and leaves the page when they have arrived. */
function useSaving({
  app,
  drafts,
  secrets,
  onSent,
  running,
  isDirty,
  reload,
}: {
  app: App;
  drafts: Draft[];
  secrets: { name: string; value: string }[];
  /** Called when the den saves new secrets. */
  onSent: () => void;
  running?: Operation;
  isDirty: boolean;
  reload: () => Promise<boolean>;
}) {
  const [refusal, setRefusal] = useState<string>();
  const [isSending, setSending] = useState(false);
  /** The change that was started here, or that this page saw running. */
  const [watched, setWatched] = useState<{ id: string; isMine: boolean }>();
  if (running?.action === "settings" && running.id !== watched?.id) {
    setWatched({ id: running.id, isMine: false });
    // The answer to this very change can be what got lost.
    setRefusal(undefined);
  }
  const operation = useDen("operations")?.find(({ id }) => id === watched?.id);
  const status = operation?.status;

  const onEnd = useRef(async () => {});
  onEnd.current = async () => {
    const isDone =
      status === "succeeded" &&
      (watched?.isMine || !isDirty || (await reload()));
    // Reading the files takes a while, and the person may have left by now.
    if (isDone && location.pathname === appSettingsPath(app.id)) {
      leaveTo(appPath(app.id));
    } else if (status !== "succeeded") void reload();
  };
  const isOver = status !== undefined && status !== "running";
  // Only the end itself counts, not what is typed after it.
  useEffect(() => {
    if (isOver) void onEnd.current();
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
        ...(secrets.length > 0 && { secrets }),
        otherChanges: app.settingsInGit?.otherChanges?.id,
      });
      setWatched({ id, isMine: true });
      if (secrets.length > 0) onSent();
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
    forgetRefusal() {
      setRefusal(undefined);
      if (isOver) setWatched(undefined);
    },
  };
}

/** Files without a form. Few people need them, so they are closed at first. */
function OtherFiles({
  drafts,
  newer,
  onChange,
}: {
  drafts: Draft[];
  newer: Record<string, SettingsFile>;
  onChange: (draft: Draft) => void;
}) {
  if (drafts.length === 0) return null;
  return (
    <SectionCard title="Other files" padded={false}>
      <List>
        {drafts.map((draft) => {
          const { git, edit } = draft;
          const name = fileName(git.path);
          const latest = newer[git.file];
          return (
            <ExpandableRow
              key={git.file}
              title={name}
              detail={
                about[name] ??
                (git.others.length > 0 ? "Other apps use it too" : undefined)
              }
              startsOpen={latest !== undefined}
              trailing={
                isChanged(draft) && (
                  <span className="text-muted-foreground">Changed</span>
                )
              }
            >
              <div className="flex flex-col gap-3 px-4 pt-1 pb-4">
                {latest && (
                  <ProblemNote
                    title={`${name} has changed in Git since you opened it`}
                    action={
                      <div className="flex flex-wrap gap-2">
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => onChange(rebase(draft, latest))}
                        >
                          Keep my changes
                        </Button>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => onChange(openDraft(latest))}
                        >
                          Discard my changes
                        </Button>
                      </div>
                    }
                  >
                    Keeping your changes undoes the ones in Git.
                  </ProblemNote>
                )}
                {git.others.length > 0 ? (
                  <p className="text-muted-foreground">
                    It can't be changed here.
                  </p>
                ) : (
                  <WholeFile
                    label={`Text of ${name}`}
                    text={edit.by === "text" ? edit.text : git.text}
                    onChange={(text) => onChange(withText(draft, text))}
                    field={() => {}}
                  />
                )}
              </div>
            </ExpandableRow>
          );
        })}
      </List>
    </SectionCard>
  );
}

const about: Record<string, string> = {
  "app.toml": "What SnakeDen has to know about the app",
  "traefik.yaml": "Its web addresses",
};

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
  const section = useRef<HTMLElement>(null);
  const canBeForm = useMemo(() => openDraft(git).edit.by === "form", [git]);
  const isUndoing = useMemo(
    () => newer !== undefined && takesBack(draft, newer),
    [draft, newer],
  );

  if (git.others.length > 0) {
    return (
      <ProblemNote level="info">
        {joinNames(git.others)} {git.others.length === 1 ? "uses" : "use"}{" "}
        {name} too, so it can't be changed here.
      </ProblemNote>
    );
  }
  /** For a button that goes away, so that the keyboard keeps its place. */
  function change(next: Draft) {
    setUnreadable(false);
    onChange(next);
    section.current?.focus({ preventScroll: true });
  }
  function toggle() {
    const next = edit.by === "form" ? toText(draft) : toForm(draft);
    // Fields that are marked as wrong can't become text, and would get lost.
    setUnreadable(next === undefined);
    if (next) onChange(next);
  }
  return (
    <section
      ref={section}
      aria-label={name}
      tabIndex={-1}
      className="flex flex-col gap-4 outline-none"
    >
      <div className="flex min-h-8 flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h2 className="min-w-0 font-medium [overflow-wrap:anywhere]">
          {git.path}
        </h2>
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
                onClick={() => change(rebase(draft, newer))}
              >
                Keep my changes
              </Button>
              <Button
                size="sm"
                variant="outline"
                onClick={() => change(openDraft(newer))}
              >
                Discard my changes
              </Button>
            </div>
          }
        >
          {isUndoing && "Keeping your changes undoes the ones in Git."}
        </ProblemNote>
      )}
      {isUnreadable && (
        <ProblemNote>
          {edit.by === "form"
            ? "Fix the settings below to see the whole file."
            : "This text can't be shown as a form."}
        </ProblemNote>
      )}
      {edit.by === "form" ? (
        <SettingsForm
          app={app}
          isOnlyFile={isSingle}
          machine={machine}
          draft={draft}
          onChange={(next) => {
            setUnreadable(false);
            onChange(next);
          }}
          onShowText={() => {
            toggle();
            // The text is much shorter than the form, and has to be on the page first.
            setTimeout(() => {
              section.current?.focus({ preventScroll: true });
              section.current?.scrollIntoView();
            });
          }}
        />
      ) : (
        <>
          {!canBeForm && (
            <p className="text-muted-foreground">
              This file can't be shown as a form.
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
