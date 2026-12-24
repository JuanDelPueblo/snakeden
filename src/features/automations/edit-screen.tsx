import { cn } from "cn";
import {
  PencilIcon,
  PlayIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
} from "lucide-react";
import {
  type SubmitEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { Link, useLocation, useSearchParams } from "wouter";
import type { AutomationForm, Work } from "@/config/change-automations.ts";
import { Problem } from "@/core/drivers.ts";
import type { App, Automation, Operation } from "@/core/types.ts";
import { unifiedDiff } from "@/core/unified-diff.ts";
import { send, useAction } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { DiffView } from "@/web/components/diff-view.tsx";
import { ExpandableRow } from "@/web/components/expandable-row.tsx";
import {
  Field,
  FormProblem,
  Select,
  SwitchField,
} from "@/web/components/form.tsx";
import { List } from "@/web/components/list.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { OperationProgress } from "@/web/components/operation-progress.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { Card, SectionCard } from "@/web/components/section-card.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { TextLink } from "@/web/components/text-link.tsx";
import { Button, buttonVariants } from "@/web/components/ui/button.tsx";
import { Input } from "@/web/components/ui/input.tsx";
import { Textarea } from "@/web/components/ui/textarea.tsx";
import { parseDiff } from "@/web/diff.ts";
import { lastResult } from "@/web/last-result.ts";
import { useDen, useRunningOperation } from "@/web/live.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";
import {
  appPath,
  appSettingsPath,
  automationsPath,
  changeAutomationPath,
} from "@/web/paths.ts";
import { forgetOperation } from "@/web/operations.ts";
import { useChangeForm } from "@/web/use-change-form.ts";
import { useLoaded } from "@/web/use-loaded.ts";
import type {
  AutomationOptions,
  AutomationPreview,
  SavedAutomation,
} from "./edit-api.ts";
import { canEdit, removeAutomation } from "./actions.tsx";
import { RunLog } from "./log.tsx";
import { NextRunText } from "./next-run.tsx";
import { openWhen, readWhenDraft, WhenCard, type WhenDraft } from "./when.tsx";

const back = { href: automationsPath, label: "Automations" };

/** Adds an automation, or changes the one in the address. */
export default function EditAutomationScreen() {
  const [search] = useSearchParams();
  const id = search.get("automation") ?? undefined;
  const automations = useDen("automations");
  const automation = automations?.find((one) => one.id === id);
  const apps = useDen("apps");
  // With another name it's another one for the machine, and what is on this page is still about it.
  const [last, setLast] = useState(automation);
  if (automation && automation !== last) setLast(automation);
  const known = automation ?? (last && id !== undefined ? last : undefined);
  const [savedName, setSavedName] = useState<string>();
  const [, navigate] = useLocation();
  /** Its first id, by one that it got here. The page stays what it is when its address follows a new name. */
  const firstIds = useRef(new Map<string, string>());
  const firstIdOf = (id: string) => firstIds.current.get(id) ?? id;
  const onSaved = useCallback(
    (name: string, automation: string) => {
      setSavedName(name);
      if (id === undefined || automation === id) return;
      firstIds.current.set(automation, firstIds.current.get(id) ?? id);
      navigate(changeAutomationPath(automation), {
        ...{ replace: true, state: history.state as unknown },
      });
    },
    [id, navigate],
  );
  const isLoading = !apps || (id && !automations);
  if (!isLoading && id && !known) {
    return (
      <NotFoundScreen
        title="Automation not found"
        back={{ href: back.href, label: "Go to Automations" }}
      />
    );
  }
  return (
    <>
      <PageHeader
        title={
          savedName ??
          (known ? `Edit ${known.shortName ?? known.name}` : "Add automation")
        }
        back={back}
      />
      <div className="max-w-2xl">
        {isLoading ? (
          <CardSkeleton cards={2} />
        ) : known ? (
          <Existing
            key={firstIdOf(id!)}
            automation={known}
            {...{ apps, onSaved }}
          />
        ) : (
          <New
            chosen={search.get("app") ?? undefined}
            isSaved={savedName !== undefined}
            {...{ apps, onSaved }}
          />
        )}
      </div>
    </>
  );
}

function New({
  apps,
  chosen,
  isSaved,
  onSaved,
}: {
  apps: App[];
  chosen?: string;
  /** Then it belongs to its app. */
  isSaved: boolean;
  onSaved: (name: string, automation: string) => void;
}) {
  const usable = apps.filter(canEdit);
  const [id, setId] = useState(
    () => usable.find((app) => app.id === chosen)?.id ?? "",
  );
  const machines = useDen("machines") ?? [];
  const app = usable.find((one) => one.id === id);
  const field = (
    <Field
      label="App"
      hint={
        usable.length < apps.length && !app
          ? "Apps that aren't in Git, or whose machine needs an update, aren't listed."
          : undefined
      }
    >
      {(props) => (
        <Select {...props} value={id} onChange={setId} required>
          <option value="" disabled>
            Choose an app
          </option>
          {usable
            .toSorted((a, b) => a.name.localeCompare(b.name))
            .map((one) => (
              <option key={one.id} value={one.id}>
                {one.name}
                {machines.length > 1 &&
                  ` on ${machines.find((machine) => machine.id === one.machineId)?.name}`}
              </option>
            ))}
        </Select>
      )}
    </Field>
  );
  if (usable.length === 0) {
    return (
      <ProblemNote level="info">
        No app can have automations yet. An app has to be in Git, and its
        machine up to date.
      </ProblemNote>
    );
  }
  return (
    <div className="flex flex-col gap-4">
      {!isSaved && <Card className="p-4">{field}</Card>}
      {/* What was typed stays when somebody chooses another app. */}
      {app && <Options {...{ app, onSaved }} />}
    </div>
  );
}

function Existing({
  automation,
  apps,
  onSaved,
}: {
  automation: Automation;
  apps: App[];
  onSaved: (name: string, automation: string) => void;
}) {
  const app = apps.find(({ id }) => id === automation.appId);
  if (!app || !canEdit(app)) {
    return (
      <ProblemNote>
        {automation.shortName ?? automation.name} can't be changed here.
      </ProblemNote>
    );
  }
  return <Options {...{ app, automation, onSaved }} />;
}

function Options({
  app,
  automation,
  onSaved,
}: {
  app: App;
  automation?: Automation;
  onSaved: (name: string, automation: string) => void;
}) {
  // The one that this page is about. Its name can change here.
  const [id] = useState(automation?.id);
  const { value, problem, again } = useLoaded<AutomationOptions>(
    `/api/automations/options?${new URLSearchParams(
      id ? { automation: id } : { app: app.id },
    )}`,
  );
  /** Those of the app before show the form until the ones of this app are there. */
  const [last, setLast] = useState(value);
  if (value && value !== last) setLast(value);
  return (
    <>
      {problem && (
        <ProblemNote
          title="Couldn't load this page"
          action={
            <Button size="sm" variant="outline" onClick={again}>
              Try again
            </Button>
          }
        >
          {problem}
        </ProblemNote>
      )}
      {last ? (
        <Editor
          {...{ app, automation, onSaved }}
          options={last}
          isReady={last.app === app.id}
        />
      ) : (
        !problem && <CardSkeleton cards={2} />
      )}
    </>
  );
}

/** What the fields hold, whether or not it's used now. */
type Draft = {
  name: string;
  when: WhenDraft;
  part: string;
  command: string;
  user: string;
  /** Undefined for a command in the app itself. */
  image?: string;
};

function openDraft(
  { parts }: AutomationOptions,
  form: AutomationForm | undefined,
): Draft {
  const work = form?.work;
  return {
    name: form?.name ?? "",
    when: openWhen(form?.when),
    part: (work?.kind === "command" && work.part) || (parts[0]?.name ?? ""),
    command: work?.command ?? "",
    user: (work?.kind === "command" && work.user) || "",
    ...(work?.kind === "image" && { image: work.image }),
  };
}

function Editor({
  app,
  automation,
  options,
  isReady,
  onSaved,
}: {
  app: App;
  automation?: Automation;
  options: AutomationOptions;
  /** Whether the options are those of the app. */
  isReady: boolean;
  onSaved: (name: string, automation: string) => void;
}) {
  const [form, setForm] = useState(options.automation);
  const [draft, setDraft] = useState(() => openDraft(options, form));
  const [appBefore, setAppBefore] = useState(options.app);
  if (options.app !== appBefore) {
    setAppBefore(options.app);
    // Its parts are others, and everything else that was typed stays.
    setDraft({ ...draft, part: options.parts[0]?.name ?? "" });
  }
  const [isTouched, setIsTouched] = useState(false);
  /** What the den answered to the last try. */
  const [saved, setSaved] = useState<SavedAutomation>();
  const [isEditing, setIsEditing] = useState(true);
  const [isNew, setIsNew] = useState(false);
  /** The one that is on the machine, which can have got another name on this page. */
  const [id, setId] = useState(automation?.id);
  const { submit, problem, operation, isDone, isBusy } = useChangeForm(
    isTouched,
    back.href,
    false,
  );
  const onEnd = useRef(() => {});
  onEnd.current = () => {
    if (!saved || saved.id !== operation?.id) return;
    const isOff = form?.isOff === true && draft.when.by !== "hand";
    setIsEditing(false);
    setIsTouched(false);
    setId(saved.automation);
    setIsNew(id === undefined);
    setForm({ ...form, ...bodyOf(draft, form), isOff, seen: saved.seen });
    onSaved(draft.name.trim(), saved.automation);
  };
  const endedId = isDone ? operation?.id : undefined;
  useEffect(() => {
    if (endedId) onEnd.current();
  }, [endedId, saved]);
  const first = useRef<HTMLInputElement>(null);
  function edit() {
    setIsEditing(true);
    // The form has to be on the page first.
    setTimeout(() => first.current?.focus());
  }
  const hasWork = !form || form.work !== undefined;
  const change = (more: Partial<Draft>) => {
    setDraft((now) => ({ ...now, ...more }));
    setIsTouched(true);
  };
  const body = {
    ...(id === undefined ? { app: app.id } : { id, seen: form?.seen }),
    ...bodyOf(draft, form),
    ...(saved &&
      !isDone && {
        tried: { automation: saved.automation, seen: saved.seen },
      }),
  };

  async function save(event: SubmitEvent) {
    event.preventDefault();
    const answer = await submit<SavedAutomation>("/api/automations/save", body);
    if (answer) setSaved(answer);
  }

  if (!isEditing && saved) {
    return (
      <Saved
        id={saved.automation}
        name={draft.name}
        isNew={isNew}
        onEdit={edit}
      />
    );
  }
  const { image } = draft;
  const waiting = app.settingsInGit?.otherChanges;
  return (
    <form onSubmit={save} className="flex flex-col gap-4">
      {waiting && (
        <ProblemNote
          title={`Git has other changes for ${app.name}`}
          action={
            <Link
              href={appPath(app.id)}
              className={cn(buttonVariants({ size: "sm", variant: "outline" }))}
            >
              Open {app.name}
            </Link>
          }
        >
          Install them first.
        </ProblemNote>
      )}
      <Card className="flex flex-col gap-5 p-4">
        <Field label="Name">
          {(props) => (
            <Input
              {...props}
              ref={first}
              value={draft.name}
              required
              maxLength={100}
              autoComplete="off"
              onChange={({ target }) => change({ name: target.value })}
            />
          )}
        </Field>
        {hasWork ? (
          <>
            {image === undefined && options.parts.length > 1 && (
              <Field label="Runs in">
                {(props) => (
                  <Select
                    {...props}
                    value={draft.part}
                    onChange={(part) => change({ part })}
                  >
                    {options.parts.map(({ name }) => (
                      <option key={name}>{name}</option>
                    ))}
                  </Select>
                )}
              </Field>
            )}
            <Field
              label="Command"
              hint="Git keeps this text. For a password, use a setting of the app, such as $DB_PASSWORD."
            >
              {(props) => (
                <Textarea
                  {...props}
                  value={draft.command}
                  required
                  maxLength={8000}
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  rows={2}
                  className="font-mono"
                  onChange={({ target }) => change({ command: target.value })}
                />
              )}
            </Field>
            {image === undefined && (
              <Field
                label="User (optional)"
                hint="Some commands need another one, such as www-data for occ of Nextcloud."
              >
                {(props) => (
                  <Input
                    {...props}
                    value={draft.user}
                    placeholder="Same as the app"
                    maxLength={130}
                    pattern="[\w][\w.\-]*(:[\w][\w.\-]*)?"
                    title="A user of the container, such as www-data or 1000:1000"
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    onChange={({ target }) => change({ user: target.value })}
                  />
                )}
              </Field>
            )}
          </>
        ) : (
          <ProblemNote
            level="info"
            action={
              <Link
                href={appSettingsPath(app.id)}
                className={cn(
                  buttonVariants({ size: "sm", variant: "outline" }),
                )}
              >
                <SlidersHorizontalIcon />
                Open settings
              </Link>
            }
          >
            {form?.isBuild
              ? "The image and the other settings of this build are in app.toml."
              : "The command is in compose.yaml."}
          </ProblemNote>
        )}
      </Card>

      <WhenCard
        app={app}
        folder={form?.folder}
        isOff={form?.isOff ?? false}
        draft={draft.when}
        onChange={(when) => change({ when })}
      />

      <Card>
        <List>
          {/* One that is there stays what it is, so the others have nothing more to choose. */}
          {hasWork && (!form || image !== undefined) && (
            <ExpandableRow
              title="More options"
              startsOpen={image !== undefined}
            >
              <MoreOptions
                draft={draft}
                canSwitch={!form}
                parts={options.parts}
                onChange={change}
              />
            </ExpandableRow>
          )}
          <ExpandableRow title="Changes in Git">
            <Preview body={body} />
          </ExpandableRow>
        </List>
      </Card>

      <FormProblem problem={problem} />
      {operation && !isDone && (
        <Card className="p-4">
          <OperationProgress operation={operation} />
        </Card>
      )}
      <div className="flex flex-wrap justify-between gap-3">
        <Button
          type="submit"
          className="max-sm:grow"
          disabled={isBusy || !isReady || waiting !== undefined}
          focusableWhenDisabled
        >
          {isBusy && <Spinner />}
          {form ? "Save automation" : "Add automation"}
        </Button>
        {automation && id && !form?.isBuild && (
          <Button
            type="button"
            variant="outline"
            className="max-sm:grow"
            disabled={isBusy || waiting !== undefined}
            focusableWhenDisabled
            onClick={() =>
              removeAutomation({ id, name: draft.name, leaves: true })
            }
          >
            <Trash2Icon />
            Remove automation
          </Button>
        )}
      </div>
      {automation && form?.isBuild && (
        <RemoveBuild
          id={automation.id}
          app={app}
          disabled={isBusy || waiting !== undefined}
        />
      )}
    </form>
  );
}

function bodyOf(draft: Draft, form: AutomationForm | undefined) {
  const { name, part, command, user, image } = draft;
  const work: Work =
    image === undefined
      ? { kind: "command", part, command, ...(user && { user }) }
      : { kind: "image", part, image, command };
  return {
    name: name.trim(),
    when: readWhenDraft(draft.when),
    ...((!form || form.work) && { work }),
  };
}

function MoreOptions({
  draft: { image, part },
  canSwitch,
  parts,
  onChange,
}: {
  draft: Draft;
  /** One that is there stays what it is. */
  canSwitch: boolean;
  parts: AutomationOptions["parts"];
  onChange: (more: Partial<Draft>) => void;
}) {
  return (
    <div className="flex flex-col gap-5 px-4 pt-1 pb-4">
      {canSwitch && (
        <SwitchField
          label="Use another image"
          hint="The command gets a container of its own, with the folders, networks and settings of the app."
          checked={image !== undefined}
          onChange={(isOn) => onChange({ image: isOn ? "" : undefined })}
        />
      )}
      {image !== undefined && (
        <>
          <Field label="Image" hint="With its version, such as postgres:18.1">
            {(props) => (
              <Input
                {...props}
                value={image}
                required
                maxLength={300}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                className="font-mono"
                onChange={({ target }) => onChange({ image: target.value })}
              />
            )}
          </Field>
          {canSwitch && parts.length > 1 && (
            <Field label="Folders and settings of">
              {(props) => (
                <Select
                  {...props}
                  value={part}
                  onChange={(part) => onChange({ part })}
                >
                  {parts.map(({ name }) => (
                    <option key={name}>{name}</option>
                  ))}
                </Select>
              )}
            </Field>
          )}
        </>
      )}
    </div>
  );
}

/** Line by line, what the commit would hold. */
function Preview({ body }: { body: Record<string, unknown> }) {
  const [state, setState] = useState<{
    files?: AutomationPreview["files"];
    problem?: string;
  }>();
  const asked = JSON.stringify(body);
  const { name, work } = body as { name: string; work?: { command: string } };
  const isMissing = name === "" || work?.command.trim() === "";
  useEffect(() => {
    if (isMissing) return;
    let isOld = false;
    // Not for each letter.
    const timer = setTimeout(async () => {
      let next: typeof state;
      try {
        next = await send<AutomationPreview>("/api/automations/save", {
          ...(JSON.parse(asked) as object),
          preview: true,
        });
      } catch (error) {
        if (!(error instanceof Problem)) throw error;
        next = { problem: error.message };
      }
      if (!isOld) setState(next);
    }, 600);
    return () => {
      isOld = true;
      clearTimeout(timer);
    };
  }, [asked, isMissing]);
  const { files, problem } = state ?? {};
  return (
    <div className="px-4 pt-1 pb-4">
      {isMissing ? (
        <p className="text-muted-foreground">Fill in the fields above first.</p>
      ) : problem ? (
        <ProblemNote>{problem}</ProblemNote>
      ) : !files ? (
        <p className="text-muted-foreground">Loading</p>
      ) : files.length === 0 ? (
        <p className="text-muted-foreground">No changes yet</p>
      ) : (
        <DiffView
          columns={["Before", "After"]}
          lines={files.flatMap(({ path, before, after }) => [
            { kind: "file" as const, text: path },
            ...parseDiff(unifiedDiff(before, after)),
          ])}
        />
      )}
    </div>
  );
}

/** Nothing else makes the image of a build, so the app needs another one with the same commit. */
function RemoveBuild({
  id,
  app,
  disabled,
}: {
  id: string;
  app: App;
  disabled: boolean;
}) {
  const [image, setImage] = useState("");
  return (
    <SectionCard
      title="Remove build"
      description={`${app.name} needs another image then, and restarts with it.`}
    >
      <div className="flex flex-col items-start gap-4">
        <div className="w-full">
          <Field label="New image" hint="With its version, such as notes:2.1.0">
            {(props) => (
              <Input
                {...props}
                value={image}
                maxLength={300}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                className="font-mono"
                onChange={({ target }) => setImage(target.value)}
              />
            )}
          </Field>
        </div>
        <Button
          type="button"
          variant="outline"
          className="max-sm:w-full"
          disabled={disabled || !image.trim()}
          focusableWhenDisabled
          onClick={() =>
            confirm({
              title: `Remove this build and use ${image.trim()}?`,
              action: "Remove build",
              destructive: true,
              run: () => send("/api/automations/remove", { id, image }),
            })
          }
        >
          <Trash2Icon />
          Remove build
        </Button>
      </div>
    </SectionCard>
  );
}

const savedId = "saved";

/** Whether a command works shows only when it runs, so that is what comes next. */
function Saved({
  id,
  name,
  isNew,
  onEdit,
}: {
  id: string;
  name: string;
  isNew: boolean;
  onEdit: () => void;
}) {
  const automation = useDen("automations")?.find((one) => one.id === id);
  const operations = useDen("operations") ?? [];
  const operation = useRunningOperation(id);
  const start = useAction<Operation>("/api/automations/run");
  const [hasRun, setHasRun] = useState(false);
  useEffect(() => {
    const card = document.getElementById(savedId);
    if (!card) return;
    // The button that had the focus is gone.
    card.tabIndex = -1;
    card.focus({ preventScroll: true });
    scrollTo({ top: 0 });
  }, []);
  const running = automation?.running || operation !== undefined;
  const last = automation && lastResult(automation, operations);
  const failed = last && !last.succeeded && !last.stopped;
  return (
    <SectionCard title={isNew ? "Added" : "Saved"} id={savedId}>
      <div className="flex flex-col gap-4">
        {automation && <NextRunText automation={automation} />}
        <div className="flex flex-wrap gap-2">
          <Button
            disabled={!automation || running || start.pending}
            focusableWhenDisabled
            onClick={async () => {
              const run = await start.run({ id });
              if (!run) return;
              forgetOperation(run.id);
              setHasRun(true);
            }}
          >
            {running || start.pending ? <Spinner /> : <PlayIcon />}
            Run now
          </Button>
          <Button variant="outline" disabled={running} onClick={onEdit}>
            <PencilIcon />
            Edit automation
          </Button>
        </div>
        {hasRun && !running && last && (
          <div role="status">
            {failed ? (
              <ProblemNote title={`${name} failed`}>
                {last.problem ?? "The log has the details."}
              </ProblemNote>
            ) : (
              <p className="font-medium">
                {last.stopped ? "Stopped" : "Finished without a problem"}
              </p>
            )}
          </div>
        )}
        {hasRun && automation && (
          <RunLog id={id} name={name} running={running} ranAt={last?.at} />
        )}
        <p>
          <TextLink href={automationsPath}>Go to Automations</TextLink>
        </p>
      </div>
    </SectionCard>
  );
}
