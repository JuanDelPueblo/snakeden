import { cn } from "cn";
import {
  CircleSlashIcon,
  DatabaseIcon,
  RotateCwIcon,
  ScrollTextIcon,
  Trash2Icon,
} from "lucide-react";
import { type SubmitEvent, useEffect, useRef, useState } from "react";
import { Link } from "wouter";
import { Problem } from "@/core/drivers.ts";
import type { App, Install, Operation } from "@/core/types.ts";
import { load, send } from "@/web/api.ts";
import { AppIcon } from "@/web/components/app-icon.tsx";
import { Fact, Facts } from "@/web/components/facts.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { OperationProgress } from "@/web/components/operation-progress.tsx";
import { AppsOutdatedNote } from "@/web/components/outdated-note.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { RecentChanges } from "@/web/components/recent-changes.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { StateCard } from "@/web/components/state-card.tsx";
import { TextLink } from "@/web/components/text-link.tsx";
import { Button, buttonVariants } from "@/web/components/ui/button.tsx";
import { toast } from "@/web/components/ui/toast.tsx";
import { formatBytes } from "@/web/format.ts";
import { useDen, useRunningOperation } from "@/web/live.ts";
import { installPath, machinePath } from "@/web/paths.ts";
import { useAppsOutdated } from "@/web/problems.ts";
import { LogPanel } from "../log-panel.tsx";
import { RemovalDialog } from "../removal.tsx";
import { PasswordField } from "./fields.tsx";
import { FirstStep } from "./first-step.tsx";
import { mistakesIn, useEntry } from "./load.ts";
import type { ContinueRequest } from "./shared.ts";
import { useRemoval } from "./use-removal.tsx";

const words: Record<Install["state"], string> = {
  installing: "Installing",
  unfinished: "Install not finished",
  removing: "Removal not finished",
  kept: "Removed, data kept",
};

/**
 * The page at the address of an app that isn't one yet, or not anymore. It has the shape of the page of
 * an app, which takes its place when the install is done.
 */
export function InstallPage({
  install,
  app,
  result,
}: {
  install: Install;
  /** It can exist already, for example when it never became healthy. */
  app?: App;
  /** How a change ended that this page saw running. */
  result?: Operation;
}) {
  const { id, name, state, dataBytes, since } = install;
  const machine = useDen("machines")?.find(
    (one) => one.id === install.machineId,
  );
  const running = useRunningOperation(id);
  const stopped = useStopped(install, result);
  const isOffline = machine?.online === false;
  const isBusy = running !== undefined || state === "installing";
  const isOutdated = useAppsOutdated() !== undefined;
  const isBlocked = isBusy || isOffline || isOutdated;
  const removal = useRemoval(install);
  const goOn = useContinue(id);
  const isDisabled = isBlocked || removal.pending || goOn.pending;
  const needs = state === "unfinished" && !isBusy ? install.needs : undefined;
  // Only the same app can use the data again.
  const entry = useEntry(state === "kept" ? install.template : undefined);
  const [isRemoving, setRemoving] = useState(false);
  const [logsOpen, setLogsOpen] = useState(false);
  const logsButton = useRef<HTMLButtonElement>(null);
  const facts = (
    <>
      <Fact name="Machine">
        {machine ? (
          <TextLink href={machinePath(machine.id)}>{machine.name}</TextLink>
        ) : (
          install.machineId
        )}
      </Fact>
      {dataBytes !== undefined && (
        <Fact name="Space in use">{formatBytes(dataBytes)}</Fact>
      )}
      {state === "kept" && (
        <Fact name="Removed">
          <RelativeTime at={since} />
        </Fact>
      )}
    </>
  );

  return (
    <>
      <div className="@container">
        <PageHeader
          title={name}
          icon={<AppIcon name={name} src={install.icon} size="lg" />}
          description={app?.description}
          back={{ href: "/apps", label: "Apps" }}
          actions={
            app && (
              <Button
                ref={logsButton}
                variant="outline"
                aria-expanded={logsOpen}
                onClick={() => setLogsOpen(!logsOpen)}
              >
                <ScrollTextIcon />
                {logsOpen ? "Hide logs" : "Show logs"}
              </Button>
            )
          }
        />
        <AppsOutdatedNote className="mb-4" />
        {/* It may be open to people although it never became healthy. */}
        {app && !isBusy && <FirstStep app={app} />}
        <div className="grid items-start gap-4 @4xl:grid-cols-[minmax(0,5fr)_minmax(0,4fr)]">
          {running ? (
            // Its first line says what the state would.
            <SectionCard title="State">
              <div className="flex flex-col gap-4">
                <OperationProgress operation={running} />
                <div className="border-t pt-3">
                  <Facts>{facts}</Facts>
                </div>
              </div>
            </SectionCard>
          ) : (
            <StateCard
              state={
                <span className="inline-flex items-center gap-1.5 text-muted-foreground">
                  {isBusy ? (
                    <Spinner className="text-primary" />
                  ) : state === "kept" ? (
                    <DatabaseIcon aria-hidden className="size-4 shrink-0" />
                  ) : (
                    <CircleSlashIcon
                      aria-hidden
                      className="size-4 shrink-0 text-warning"
                    />
                  )}
                  {words[state]}
                </span>
              }
              actions={
                !isBusy && (
                  <>
                    {state === "unfinished" && (
                      <>
                        {!needs?.length && (
                          <Button
                            disabled={isDisabled}
                            focusableWhenDisabled
                            onClick={() => goOn.run()}
                          >
                            {goOn.pending ? <Spinner /> : <RotateCwIcon />}
                            Try again
                          </Button>
                        )}
                        <Button
                          variant="outline"
                          disabled={isDisabled}
                          focusableWhenDisabled
                          onClick={() =>
                            removal.remove(() => setRemoving(true))
                          }
                        >
                          {removal.pending ? <Spinner /> : <Trash2Icon />}
                          Remove app
                        </Button>
                      </>
                    )}
                    {state === "removing" && (
                      <Button
                        disabled={isDisabled}
                        focusableWhenDisabled
                        onClick={removal.goOn}
                      >
                        {removal.pending && <Spinner />}
                        Continue removing
                      </Button>
                    )}
                    {state === "kept" && (
                      <>
                        {entry && (
                          <Link
                            href={installPath(
                              entry.id,
                              new URLSearchParams({
                                name: id.slice(id.indexOf("/") + 1),
                                machine: install.machineId,
                              }).toString(),
                            )}
                            className={cn(
                              buttonVariants({ variant: "outline" }),
                            )}
                          >
                            Install again
                          </Link>
                        )}
                        <Button
                          variant="outline"
                          disabled={isDisabled}
                          focusableWhenDisabled
                          onClick={removal.deleteData}
                        >
                          {removal.pending ? <Spinner /> : <Trash2Icon />}
                          Delete data
                        </Button>
                      </>
                    )}
                  </>
                )
              }
              note={
                isOffline ? (
                  <ProblemNote>
                    {machine.name} is offline, so nothing can be done here.
                  </ProblemNote>
                ) : (
                  needs &&
                  needs.length > 0 && (
                    <NeededPasswords
                      needs={needs}
                      mistakes={goOn.mistakes}
                      disabled={isDisabled}
                      isPending={goOn.pending}
                      onSubmit={goOn.run}
                    />
                  )
                )
              }
              operation={stopped}
              facts={facts}
            />
          )}
          <RecentChanges kind="app" id={id} />
        </div>
      </div>
      <RemovalDialog
        app={install}
        open={isRemoving}
        onClose={() => setRemoving(false)}
      />
      {app && (
        <LogPanel
          app={app}
          open={logsOpen}
          onClose={() => {
            setLogsOpen(false);
            logsButton.current?.focus();
          }}
        />
      )}
    </>
  );
}

/** Passwords that the den doesn't have, because it never writes one down. */
function NeededPasswords({
  needs,
  mistakes,
  disabled,
  isPending,
  onSubmit,
}: {
  needs: NonNullable<Install["needs"]>;
  mistakes: Record<string, string>;
  disabled: boolean;
  isPending: boolean;
  onSubmit: (answers: Record<string, string>) => void;
}) {
  const [typed, setTyped] = useState<Record<string, string>>({});
  const [isTried, setTried] = useState(false);
  const form = useRef<HTMLFormElement>(null);
  const isWrong = Object.keys(mistakes).length > 0;
  useEffect(() => {
    if (isWrong) focusMistake(form.current);
  }, [isWrong, mistakes]);

  function submit(event: SubmitEvent) {
    event.preventDefault();
    if (disabled) return;
    setTried(true);
    if (needs.every(({ id }) => typed[id])) onSubmit(typed);
    else setTimeout(() => focusMistake(form.current));
  }
  return (
    <form
      ref={form}
      noValidate
      onSubmit={submit}
      className="flex flex-col gap-4 border-t pt-4"
    >
      {needs.map(({ id, label }) => (
        <PasswordField
          key={id}
          label={label}
          value={typed[id] ?? ""}
          mistake={
            isTried && !typed[id] ? "This can't be empty." : mistakes[id]
          }
          onChange={(value) => setTyped({ ...typed, [id]: value })}
        />
      ))}
      <div className="flex justify-end">
        <Button
          type="submit"
          disabled={disabled}
          focusableWhenDisabled
          className="max-sm:grow"
        >
          {isPending ? <Spinner /> : <RotateCwIcon />}
          Try again
        </Button>
      </div>
    </form>
  );
}

const focusMistake = (form: HTMLElement | null) =>
  form?.querySelector<HTMLElement>("[aria-invalid=true]")?.focus();

/** Goes on with an install that stopped. */
function useContinue(id: string) {
  const [pending, setPending] = useState(false);
  const [mistakes, setMistakes] = useState<Record<string, string>>({});
  async function run(answers?: Record<string, string>) {
    setPending(true);
    setMistakes({});
    try {
      const request: ContinueRequest = { id, answers };
      await send("/api/install/continue", request);
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      const found = mistakesIn(error);
      if (found) {
        setMistakes(
          Object.fromEntries(found.map(({ field, text }) => [field, text])),
        );
      } else if (error.status !== 401) {
        toast.add({ type: "error", title: error.message });
      }
    } finally {
      setPending(false);
    }
  }
  return { run, pending, mistakes };
}

/** The change that stopped in the middle, which says why. The live state holds only the newest ones. */
function useStopped({ id, state }: Install, result?: Operation) {
  const isStopped = state === "unfinished" || state === "removing";
  const live = useDen("operations")?.filter(({ target }) => target.id === id);
  const isKnown = live !== undefined && live.length > 0;
  const [older, setOlder] = useState<Operation>();
  useEffect(() => {
    if (!isStopped || isKnown) return;
    const leaving = new AbortController();
    load<{ operations: Operation[] }>(
      `/api/operations?${new URLSearchParams({ kind: "app", target: id })}`,
      leaving.signal,
    ).then(
      ({ operations }) => setOlder(operations[0]),
      // The page works without it, and the list of changes says that it couldn't be loaded.
      () => {},
    );
    return () => leaving.abort();
  }, [id, isStopped, isKnown]);
  if (!isStopped) return result;
  const last = live?.toSorted((a, b) => (a.id < b.id ? 1 : -1))[0] ?? older;
  return last?.status === "succeeded" ? undefined : last;
}
