import { ArrowUpRightIcon, FileCodeIcon } from "lucide-react";
import {
  Fragment,
  type ReactNode,
  type SubmitEvent,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Link, useParams } from "wouter";
import { Problem } from "@/core/drivers.ts";
import type { Machine, Operation } from "@/core/types.ts";
import { send } from "@/web/api.ts";
import { AppIcon } from "@/web/components/app-icon.tsx";
import { confirm } from "@/web/components/confirm.tsx";
import { EmptyState, ProblemNote } from "@/web/components/notes.tsx";
import { OperationProgress } from "@/web/components/operation-progress.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { Card, SectionCard } from "@/web/components/section-card.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button, buttonVariants } from "@/web/components/ui/button.tsx";
import { Switch } from "@/web/components/ui/switch.tsx";
import { useDen } from "@/web/live.ts";
import { useLeaveQuestion } from "@/web/navigation.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";
import {
  addMachinePath,
  appPath,
  installPath,
  machinePath,
} from "@/web/paths.ts";
import { AccessField } from "../access-field.tsx";
import { QuestionField, SelectField, TextField } from "./fields.tsx";
import { FirstStepNote } from "./first-step.tsx";
import {
  type Fields,
  fillIn,
  questionsOf,
  requestOf,
  type Subject,
  type Typed,
} from "./form.ts";
import { SetupNote } from "./setup-note.tsx";
import { canInstall, useCatalog, useSite } from "./load.ts";
import { OwnFile, type Pasted } from "./own-file.tsx";
import { Review } from "./review.tsx";
import {
  type AnswerMistake,
  type CatalogEntry,
  type InstallPlan,
  type InstallRequest,
  type InstallSite,
  kindOf,
  type OwnApp,
} from "./shared.ts";

const above = installPath();
const back = { href: above, label: "Install app" };

type Refused = { mistakes: AnswerMistake[] };
const isRefused = (answer: object): answer is Refused => "mistakes" in answer;

export default function InstallScreen() {
  const { template: id } = useParams<{ template: string }>();
  const machines = useDen("machines");
  if (!machines) return <Waiting />;
  const hosts = machines.filter(canInstall);
  if (hosts.length === 0) {
    return (
      <Waiting>
        <Card>
          <EmptyState
            title="No machine for apps yet"
            action={
              <Link href={addMachinePath} className={buttonVariants()}>
                Add machine
              </Link>
            }
          />
        </Card>
      </Waiting>
    );
  }
  if (id === "own") return <InstallPage key={id} hosts={hosts} />;
  return <FromCatalog key={id} id={id} hosts={hosts} />;
}

const Waiting = ({ children = <CardSkeleton /> }: { children?: ReactNode }) => (
  <>
    <PageHeader title="Install app" back={back} />
    {children}
  </>
);

function FromCatalog({ id, hosts }: { id: string; hosts: Machine[] }) {
  const { templates, problem, reload } = useCatalog();
  const template = templates?.find((one) => one.id === id);
  if (template) return <InstallPage template={template} hosts={hosts} />;
  if (templates) {
    return (
      <NotFoundScreen
        title="App not found"
        back={{ href: above, label: "Show all apps" }}
      />
    );
  }
  return (
    <Waiting>
      {problem && <LoadProblem problem={problem} onTryAgain={reload} />}
    </Waiting>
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
      title="Couldn't load this page"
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

/** The form, then the review, then the install itself. A pasted file comes before all of them. */
function InstallPage({
  template,
  hosts,
}: {
  template?: CatalogEntry;
  hosts: Machine[];
}) {
  const [machineId, setMachineId] = useState(
    () => (hosts.find(({ online }) => online) ?? hosts[0]!).id,
  );
  const machine = hosts.find(({ id }) => id === machineId);
  const { site, problem: siteProblem, reload } = useSite(machineId);

  const [pasted, setPasted] = useState<Pasted>({ compose: "", env: "" });
  /** What the den has found in the pasted file. */
  const [own, setOwn] = useState<OwnApp>();
  const [typed, setTyped] = useState<Typed>({ answers: {} });
  const [mistakes, setMistakes] = useState<AnswerMistake[]>([]);
  const [problem, setProblem] = useState<string>();
  const [review, setReview] = useState<{
    request: InstallRequest;
    plan: InstallPlan;
  }>();
  const [isPending, setPending] = useState(false);
  const [started, setStarted] = useState<Operation>();

  const subject: Subject = { template, own };
  const fields = fillIn(typed, subject, site, location.hostname);
  const isPasting = !template && !own;

  const form = useRef<HTMLFormElement>(null);
  const mainButton = useRef<HTMLButtonElement>(null);
  /** What takes the focus once the form is on the page again. */
  const focusNext = useRef<"mistake" | "button" | "form">(undefined);
  useLayoutEffect(() => {
    if (!form.current || isPending || !focusNext.current) return;
    if (focusNext.current === "form") {
      focusNext.current = undefined;
      form.current.focus({ preventScroll: true });
      return;
    }
    const wrong =
      focusNext.current === "mistake" &&
      form.current.querySelector<HTMLElement>("[aria-invalid=true]");
    focusNext.current = undefined;
    (wrong || mainButton.current)?.focus();
  });

  const isDirty =
    pasted.compose !== "" ||
    pasted.env !== "" ||
    Object.keys(typed).length > 1 ||
    Object.keys(typed.answers).length > 0;
  const stepBack = review ? closeReview : own ? changeFile : undefined;
  useLeaveQuestion(
    isDirty && !started,
    above,
    (leave) =>
      confirm({
        title: "Discard this install?",
        action: "Discard install",
        destructive: true,
        run: async () => leave(),
      }),
    !started && stepBack ? () => !isPending && stepBack() : undefined,
  );

  /** What was wrong with these may be right now. */
  function forget(...changed: string[]) {
    setProblem(undefined);
    setMistakes((before) =>
      before.filter(({ field }) => !changed.includes(field)),
    );
  }
  function change(next: Partial<Omit<Fields, "answers">>) {
    setTyped((before) => ({ ...before, ...next }));
    const isOpens = "service" in next || "port" in next;
    // The address follows the name, so what was wrong with it may be gone too.
    forget(
      ...Object.keys(next),
      ...("name" in next ? ["address"] : []),
      ...("address" in next ? ["access"] : []),
      ...(isOpens ? ["opens"] : []),
      "app",
    );
  }
  function answer(id: string, value: string) {
    setTyped((before) => ({
      ...before,
      answers: { ...before.answers, [id]: value },
    }));
    forget(id, "app");
  }

  function refuse({ mistakes: found }: Refused, message?: string) {
    setMistakes(found);
    setProblem(message);
    setReview(undefined);
    focusNext.current = "mistake";
  }

  /** Does something that the den can refuse, and shows why. */
  async function attempt(work: () => Promise<void>) {
    if (isPending) return;
    setPending(true);
    setProblem(undefined);
    setMistakes([]);
    try {
      await work();
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      setProblem(error.message);
      focusNext.current = "button";
    } finally {
      setPending(false);
    }
  }

  const readFile = () =>
    attempt(async () => {
      const answer = await send<OwnApp | Refused>("/api/install/read", {
        ...{ machine: machineId, name: "", answers: {} },
        ...pasted,
      });
      if (isRefused(answer)) return refuse(answer);
      setOwn(answer);
      focusNext.current = "form";
      scrollTo(0, 0);
    });

  async function plan(request: InstallRequest, message?: string) {
    const answer = await send<InstallPlan | Refused>(
      "/api/install/plan",
      request,
    );
    if (isRefused(answer)) return refuse(answer, message);
    setReview({ request, plan: answer });
    setProblem(message);
  }

  const install = () =>
    attempt(async () => {
      const { request, plan: seen } = review!;
      try {
        const answer = await send<Operation | Refused>("/api/install/start", {
          ...request,
          plan: seen.id,
        });
        if (isRefused(answer)) return refuse(answer);
        setStarted(answer);
        scrollTo(0, 0);
      } catch (error) {
        const isOther = error instanceof Problem && error.status === 409;
        if (!isOther) throw error;
        // Something has changed since. The person looks at it again, with the reason above it.
        await plan(request, error.message);
      }
    });

  function submit(event: SubmitEvent) {
    event.preventDefault();
    void (isPasting
      ? readFile()
      : attempt(() => plan(requestOf(machineId, subject, fields, pasted))));
  }

  function changeFile() {
    focusNext.current = "form";
    setOwn(undefined);
    setMistakes([]);
    setProblem(undefined);
  }

  function closeReview() {
    focusNext.current = "button";
    setProblem(undefined);
    setReview(undefined);
  }

  const mistakeAt = (field: string) =>
    mistakes.find((one) => one.field === field)?.text;
  const shown = new Set([
    ...["name", "address", "access", "opens"],
    ...questionsOf(subject).map(({ id }) => id),
    // The page with the file shows all of them itself.
    ...(isPasting ? mistakes.map(({ field }) => field) : []),
  ]);
  const others = mistakes.filter(({ field }) => !shown.has(field));

  return (
    <>
      <Header template={template} />
      <div className="max-w-3xl">
        {started ? (
          <Progress
            started={started}
            onBack={() => {
              focusNext.current = "form";
              setStarted(undefined);
              setReview(undefined);
              scrollTo(0, 0);
            }}
          />
        ) : review ? (
          <Review
            machine={machine?.name ?? machineId}
            plan={review.plan}
            problem={problem}
            isPending={isPending}
            onBack={closeReview}
            onInstall={install}
          />
        ) : (
          <form
            ref={form}
            noValidate
            onSubmit={submit}
            aria-label={isPasting ? "Your file" : "Your answers"}
            tabIndex={-1}
            className="outline-none"
          >
            <fieldset
              disabled={isPending}
              className="flex min-w-0 flex-col gap-4"
            >
              {hosts.length > 1 && (
                <SectionCard title="Where it runs">
                  <SelectField
                    label="Machine"
                    value={machineId}
                    onChange={(id) => {
                      setMachineId(id);
                      setMistakes([]);
                      setProblem(undefined);
                    }}
                    options={hosts.map(({ id, name }) => ({
                      ...{ value: id, label: name },
                    }))}
                  />
                </SectionCard>
              )}
              {siteProblem && (
                <LoadProblem problem={siteProblem} onTryAgain={reload} />
              )}
              {site?.needsGitHub ? (
                <SetupNote />
              ) : (
                site?.problem && <ProblemNote>{site.problem}</ProblemNote>
              )}
              {!site && !siteProblem && <CardSkeleton cards={1} />}
              {site && !site.problem && isPasting && (
                <OwnFile
                  pasted={pasted}
                  mistakes={mistakes}
                  onChange={(next) => {
                    setPasted((before) => ({ ...before, ...next }));
                    setMistakes([]);
                    setProblem(undefined);
                  }}
                />
              )}
              {site && !site.problem && !isPasting && (
                <Questions
                  subject={subject}
                  fields={fields}
                  site={site}
                  mistakeAt={mistakeAt}
                  onChange={change}
                  onAnswer={answer}
                />
              )}
              {(problem || others.length > 0) && (
                <div role="alert" className="flex flex-col gap-2">
                  {problem && <ProblemNote>{problem}</ProblemNote>}
                  {others.map(({ field, text }) => (
                    <ProblemNote
                      key={text}
                      action={
                        field === "machine" && (
                          <Link
                            href={machinePath(machineId)}
                            className={buttonVariants({
                              ...{ size: "sm", variant: "outline" },
                            })}
                          >
                            Show machine
                          </Link>
                        )
                      }
                    >
                      {text}
                    </ProblemNote>
                  ))}
                </div>
              )}
              {site && !site.problem && (
                <div className="flex flex-wrap gap-2">
                  <Button
                    ref={mainButton}
                    type="submit"
                    disabled={
                      isPending || (isPasting && pasted.compose.trim() === "")
                    }
                    focusableWhenDisabled
                    className="max-sm:grow"
                  >
                    {isPending && <Spinner />}
                    {isPasting ? "Read file" : "Review install"}
                  </Button>
                  {own && (
                    <Button
                      variant="outline"
                      onClick={changeFile}
                      className="max-sm:grow"
                    >
                      Change file
                    </Button>
                  )}
                </div>
              )}
            </fieldset>
          </form>
        )}
      </div>
    </>
  );
}

function Header({ template }: { template?: CatalogEntry }) {
  if (!template) {
    return (
      <PageHeader
        title="Install another app"
        icon={
          <span
            aria-hidden
            className="grid size-12 shrink-0 place-items-center rounded-xl bg-secondary text-muted-foreground"
          >
            <FileCodeIcon className="size-6" />
          </span>
        }
        back={back}
      />
    );
  }
  const { name, icon, description, website } = template;
  return (
    <PageHeader
      title={`Install ${name}`}
      icon={<AppIcon name={name} src={icon} size="lg" />}
      description={
        <>
          <span className="mr-2">{description}</span>{" "}
          <a
            href={website}
            target="_blank"
            rel="noreferrer"
            className="whitespace-nowrap underline decoration-foreground/35 underline-offset-3 hover:decoration-current pointer-coarse:relative pointer-coarse:after:absolute pointer-coarse:after:-inset-x-2 pointer-coarse:after:-inset-y-3.5"
          >
            Website
            <ArrowUpRightIcon aria-hidden className="ml-0.5 inline size-3.5" />
            <span className="sr-only"> (opens in a new tab)</span>
          </a>
        </>
      }
      back={back}
    />
  );
}

function Questions({
  subject,
  fields,
  site,
  mistakeAt,
  onChange,
  onAnswer,
}: {
  subject: Subject;
  fields: Fields;
  site: InstallSite;
  mistakeAt: (field: string) => string | undefined;
  onChange: (next: Partial<Omit<Fields, "answers">>) => void;
  onAnswer: (id: string, value: string) => void;
}) {
  const pool = site.pools[0] ?? "tank";
  const questions = questionsOf(subject);
  const { own, template } = subject;
  const isOpened = template !== undefined || fields.service !== "";
  return (
    <>
      <SectionCard title="Name and address">
        <div className="flex flex-col gap-4">
          <TextField
            label="Name"
            value={fields.name}
            mistake={mistakeAt("name")}
            maxLength={60}
            onChange={(name) => onChange({ name })}
          />
          {own && (
            <SelectField
              label="Service that people open"
              value={fields.service}
              onChange={(service) => onChange({ service, port: undefined })}
              options={[
                ...own.services.map(({ name }) => ({
                  ...{ value: name, label: name },
                })),
                { value: "", label: "Nothing, it runs in the background" },
              ]}
            />
          )}
          {isOpened && (
            <TextField
              label="Address"
              inputMode="url"
              value={fields.address}
              mistake={mistakeAt("address")}
              onChange={(address) => onChange({ address })}
            />
          )}
          {isOpened && !template?.isLogin && (
            <AccessField
              value={fields.access}
              login={site.login?.name}
              clients={template?.loginHint}
              reach={site.reach}
              mistake={mistakeAt("access")}
              onChange={(access) => onChange({ access })}
            />
          )}
          {own && isOpened && (
            <TextField
              label="Port in the app"
              hint="The number behind the colon in the file, or the one from its documentation."
              inputMode="numeric"
              maxLength={5}
              value={fields.port}
              mistake={mistakeAt("opens")}
              onChange={(port) => onChange({ port })}
            />
          )}
        </div>
      </SectionCard>
      {questions.length > 0 && (
        <SectionCard title={own ? "Open questions" : "Settings"}>
          <div className="flex flex-col gap-4">
            {questions.map((question) => {
              const { id, orFolder } = question;
              const isWhat = kindOf(id);
              return (
                <Fragment key={id}>
                  {orFolder && (
                    <SelectField
                      label={`Type of ${orFolder}`}
                      hint="The Compose file doesn't say."
                      value={fields.answers[isWhat]!}
                      onChange={(value) => onAnswer(isWhat, value)}
                      options={[
                        { value: "file", label: "A file" },
                        { value: "folder", label: "An empty folder" },
                      ]}
                    />
                  )}
                  {fields.answers[isWhat] !== "folder" && (
                    <QuestionField
                      question={question}
                      pool={pool}
                      value={fields.answers[id]!}
                      mistake={mistakeAt(id)}
                      onChange={(value) => onAnswer(id, value)}
                    />
                  )}
                </Fragment>
              );
            })}
          </div>
        </SectionCard>
      )}
      <UpdatesItself
        checked={fields.updatesItself}
        onChange={(updatesItself) => onChange({ updatesItself })}
      />
    </>
  );
}

function UpdatesItself({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const label = useId();
  const about = useId();
  return (
    <div className="flex items-start justify-between gap-4 border-t pt-4">
      <div className="min-w-0">
        <p id={label} className="font-medium">
          Automatic updates
        </p>
        <p id={about} className="text-muted-foreground">
          Install new versions without asking, and take back one that doesn't
          work.
        </p>
      </div>
      <Switch
        aria-labelledby={label}
        aria-describedby={about}
        checked={checked}
        onCheckedChange={onChange}
        className="mt-0.5"
      />
    </div>
  );
}

/** The install while it runs, and what comes after it. */
function Progress({
  started,
  onBack,
}: {
  started: Operation;
  onBack: () => void;
}) {
  const operation =
    useDen("operations")?.find(({ id }) => id === started.id) ?? started;
  const app = useDen("apps")?.find(({ id }) => id === started.target.id);
  const { status, firstStep, target } = operation;
  const [link] = app?.links ?? [];
  const region = useRef<HTMLDivElement>(null);
  // The button that had it is gone.
  useEffect(() => region.current?.focus({ preventScroll: true }), []);
  return (
    <div
      ref={region}
      role="group"
      aria-label="Install"
      tabIndex={-1}
      className="flex flex-col gap-4 outline-none"
    >
      <div className="border-t pt-4">
        <OperationProgress operation={operation} />
      </div>
      {status === "succeeded" && firstStep && (
        <FirstStepNote step={firstStep} />
      )}
      {status !== "running" && (
        <div className="flex flex-wrap gap-2">
          {status === "succeeded" ? (
            <>
              {link && (
                <a
                  href={link.url}
                  target="_blank"
                  rel="noreferrer"
                  className={buttonVariants({ className: "max-sm:grow" })}
                >
                  Open app
                  <ArrowUpRightIcon aria-hidden />
                  <span className="sr-only"> (opens in a new tab)</span>
                </a>
              )}
              <Link
                href={appPath(target.id)}
                className={buttonVariants({
                  ...{ variant: "outline", className: "max-sm:grow" },
                })}
              >
                Show app
              </Link>
            </>
          ) : (
            <Button onClick={onBack} className="max-sm:grow">
              Change answers
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
