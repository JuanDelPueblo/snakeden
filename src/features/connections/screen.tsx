import { cn } from "cn";
import { ArrowUpRightIcon, HistoryIcon, RefreshCwIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Link, Redirect, useParams } from "wouter";
import type { ListedConnection } from "@/core/connection-list.ts";
import { Problem, type ConnectionToken } from "@/core/drivers.ts";
import { send, useAction } from "@/web/api.ts";
import { Fact, Facts } from "@/web/components/facts.tsx";
import { List, ListRow, RowTime } from "@/web/components/list.tsx";
import { EmptyState, ProblemNote } from "@/web/components/notes.tsx";
import { OperationProgress } from "@/web/components/operation-progress.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { RelativeTime, useNow } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button, buttonVariants } from "@/web/components/ui/button.tsx";
import { TextLink } from "@/web/components/text-link.tsx";
import { formatDate, formatDuration } from "@/web/format.ts";
import { useDen, useLive, useRunningOperation } from "@/web/live.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";
import { backupTargetPath, machinePath } from "@/web/paths.ts";
import { useLoaded } from "@/web/use-loaded.ts";
import { DayStrip } from "./day-strip.tsx";
import { useConnections } from "./list-card.tsx";
import { ConnectionIcon, ConnectionState } from "./parts.tsx";
import type { ConnectionPage, PastEvent } from "./shared.ts";
import { ReplaceDialog, type Replacing, TokenCard } from "./token-card.tsx";

// A short phone can fit the test button above the bottom bar while the result is below it.
function revealTestResult(element: HTMLDivElement | null) {
  element?.scrollIntoView({ block: "nearest" });
}

const settings = { href: "/settings", label: "Settings" };

export default function ConnectionScreen() {
  const { kind, machine, name } = useParams<{
    kind?: string;
    machine?: string;
    name?: string;
  }>();
  const all = useConnections();
  // Preserve bookmarks for the former list.
  if (!kind) return <Redirect href={settings.href} replace />;
  if (!all) return <PageHeader title="Connection" back={settings} />;
  const id = [kind, machine, name].filter(Boolean).join("/");
  const found = all.find((one) => one.id === id);
  if (found) return <Page key={id} connection={found} />;
  return (
    <NotFoundScreen
      title="Connection not found"
      back={{ ...settings, label: "Go to Settings" }}
    />
  );
}

function parentOf({ kind, id, machineId }: ListedConnection) {
  if (kind === "machine" && machineId)
    return { href: machinePath(machineId), label: "Machine overview" };
  if (kind === "backups")
    return {
      href: backupTargetPath(id.slice("backups/".length)),
      label: "Backups",
    };
  if (id === "ntfy")
    return { href: "/settings/notifications#topics", label: "Notifications" };
  return settings;
}

function Page({ connection }: { connection: ListedConnection }) {
  const { id, name, purpose, state, problem } = connection;
  const isConnected = useLive("connected");
  const [tests, setTests] = useState(0);
  const [tokenApp, setTokenApp] = useState("");
  const saving = useRunningOperation(tokenApp);
  const minute = Math.floor(useNow() / 60_000);
  // Another address each time that something may have changed. The old answer stays until the next one.
  const seen = [state, problem, isConnected, tests, saving?.id, minute].join();
  const {
    value: page,
    problem: failure,
    again,
  } = useLoaded<ConnectionPage>(
    `/api/connections/one?${new URLSearchParams({ id, seen })}`,
  );
  const [replacing, setReplacing] = useState<Replacing>();
  const app = useDen("apps")?.find((one) => one.id === page?.tokenApp);
  const saveAgain = useAction("/api/connections/replace-token");
  if (page && (page.tokenApp ?? "") !== tokenApp) {
    setTokenApp(page.tokenApp ?? "");
  }
  const [testing, setTesting] = useState(false);
  const [tested, setTested] = useState<
    { tookMs: number } | { problem: string }
  >();

  async function save() {
    // Whoever saves installs these too, so they have to be seen first.
    if (app?.settingsInGit?.otherChanges) return setReplacing({});
    await saveAgain.run({ id, tokens: [] });
    setTests((count) => count + 1);
  }

  async function runTest() {
    setTesting(true);
    setTested(undefined);
    try {
      setTested(
        await send<{ tookMs: number }>("/api/connections/test", { id }),
      );
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      setTested({ problem: error.message });
    } finally {
      setTests((count) => count + 1);
      setTesting(false);
    }
  }

  return (
    <>
      <PageHeader
        title={name}
        description={purpose}
        icon={<ConnectionIcon connection={connection} large />}
        back={parentOf(connection)}
        actions={
          <>
            {!page?.isUntestable && (
              <Button
                variant="outline"
                disabled={!page || testing}
                focusableWhenDisabled
                onClick={runTest}
              >
                {testing ? <Spinner /> : <RefreshCwIcon />}
                Test connection
              </Button>
            )}
            <WhereTo connection={connection} link={page?.link} />
          </>
        }
      />
      {tested && (
        <div role="status" ref={revealTestResult} className="mb-4">
          {"problem" in tested ? (
            <ProblemNote title={`Couldn't reach ${name}`}>
              {tested.problem}
            </ProblemNote>
          ) : (
            <ProblemNote level="info" title={`${name} answered`}>
              Took {formatDuration(tested.tookMs)}.
            </ProblemNote>
          )}
        </div>
      )}
      {failure && !page && (
        <ProblemNote
          title="Couldn't load this connection"
          action={
            <Button variant="outline" size="sm" onClick={again}>
              Try again
            </Button>
          }
        >
          {failure}
        </ProblemNote>
      )}
      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,5fr)_minmax(0,4fr)]">
        <div className="flex min-w-0 flex-col gap-4">
          <SectionCard
            title="State"
            action={<ConnectionState connection={connection} />}
          >
            <div className="flex flex-col gap-4">
              <Trouble
                connection={connection}
                page={page}
                action={
                  <ReplaceButton
                    page={page}
                    onReplace={setReplacing}
                    problem={problem}
                    isBusy={saving !== undefined}
                  />
                }
              />
              {connection.alerts?.map(({ id, title, text }) => (
                <ProblemNote key={id} title={title}>
                  {text}
                </ProblemNote>
              ))}
              {page ? (
                <>
                  <DayStrip day={page.day} />
                  <PageFacts connection={connection} page={page} />
                  {page.settings && (
                    <p>
                      <TextLink href={page.settings.url}>
                        {page.settings.label}
                      </TextLink>
                    </p>
                  )}
                </>
              ) : (
                !failure && <ListSkeleton rows={2} />
              )}
            </div>
          </SectionCard>
          {saving && (
            <SectionCard title="SnakeDen's settings">
              <OperationProgress operation={saving} />
            </SectionCard>
          )}
          {page && page.tokens.length > 0 && (
            <TokenCard
              page={page}
              onReplace={setReplacing}
              onSave={save}
              isBusy={saving !== undefined || saveAgain.pending}
            />
          )}
        </div>
        {page && (
          <div className="flex min-w-0 flex-col gap-4">
            <SectionCard title={`Without ${name}`}>
              <p>{page.without}</p>
            </SectionCard>
            <SectionCard title="Latest events" padded={false}>
              <Events events={page.events} />
            </SectionCard>
          </div>
        )}
      </div>
      <ReplaceDialog
        connection={id}
        tokens={page?.tokens ?? []}
        app={app}
        replacing={replacing}
        onFailed={() => setTests((count) => count + 1)}
        onClose={() => setReplacing(undefined)}
      />
    </>
  );
}

/** Most things answer again by themselves, so it takes a while until somebody has to do something. */
const patienceMs = 10 * 60_000;

function Trouble({
  connection: { state, problem, advice, answeredAt },
  page,
  action,
}: {
  connection: ListedConnection;
  page: ConnectionPage | undefined;
  action: ReactNode;
}) {
  const now = useNow();
  if (!problem) return null;
  // The card of the tokens says more about these.
  const isUnsaved = page?.tokens.some(
    ({ name, isUnsaved }) => isUnsaved && problem.includes(name),
  );
  if (state !== "failed" && isUnsaved) return null;
  if (!advice) return <ProblemNote action={action}>{problem}</ProblemNote>;
  const ms = answeredAt ? now - Date.parse(answeredAt) : Infinity;
  return (
    <ProblemNote
      title={
        answeredAt ? `No answer for ${formatDuration(ms, 1)}` : "No answer yet"
      }
      action={action}
    >
      {ms > patienceMs && advice}
    </ProblemNote>
  );
}

/** Next to a problem that a new token solves. */
function ReplaceButton({
  page,
  problem = "",
  onReplace,
  isBusy,
}: {
  page: ConnectionPage | undefined;
  problem?: string;
  onReplace: (token: ConnectionToken) => void;
  isBusy: boolean;
}) {
  const tokens = page?.tokenApp ? page.tokens.filter((one) => one.newAt) : [];
  const token = tokens.find(({ name }) => problem.includes(name));
  if (!token) return null;
  return (
    <Button
      size="sm"
      variant="outline"
      disabled={isBusy}
      onClick={() => onReplace(token)}
    >
      Replace token
    </Button>
  );
}

function PageFacts({
  connection: { state, kind },
  page: { since, facts },
}: {
  connection: ListedConnection;
  page: ConnectionPage;
}) {
  const works = state === "connected";
  const words =
    kind === "backups"
      ? works
        ? "No problems since"
        : "Needs attention since"
      : works
        ? "Connected since"
        : "Not connected since";
  return (
    <Facts>
      {since && state !== "connecting" && (
        <Fact name={words}>{formatDate(since)}</Fact>
      )}
      {facts.map(({ name, value, isDate }) => (
        <Fact key={name} name={name}>
          {isDate ? <RelativeTime at={value} /> : value}
        </Fact>
      ))}
    </Facts>
  );
}

function Events({ events }: { events: PastEvent[] }) {
  if (events.length === 0) {
    return <EmptyState icon={<HistoryIcon />} title="No events yet" />;
  }
  return (
    <List>
      {events.map(({ at, text, isProblem, lastedMs }) => (
        <ListRow
          key={`${at} ${text}`}
          title={
            <span
              className={cn(
                isProblem ? "font-medium text-warning" : "font-normal",
              )}
            >
              {text}
            </span>
          }
          detail={
            lastedMs !== undefined && `For ${formatDuration(lastedMs, 1)}`
          }
          trailing={
            <RowTime>
              <RelativeTime at={at} />
            </RowTime>
          }
        />
      ))}
    </List>
  );
}

/** External services and the machine that runs the home den. */
function WhereTo({
  connection: { kind, machineId },
  link,
}: {
  connection: ListedConnection;
  link: ConnectionPage["link"];
}) {
  const look = buttonVariants({ variant: "outline" });
  if (link) {
    return (
      <a href={link.url} target="_blank" rel="noreferrer" className={look}>
        {link.label}
        <ArrowUpRightIcon aria-hidden />
        <span className="sr-only"> (opens in a new tab)</span>
      </a>
    );
  }
  if (kind !== "den" || !machineId) return null;
  return (
    <Link href={machinePath(machineId)} className={look}>
      Show machine
    </Link>
  );
}
