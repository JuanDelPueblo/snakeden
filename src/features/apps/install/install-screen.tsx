import { ArrowUpRightIcon, FileCodeIcon } from "lucide-react";
import {
  type ReactNode,
  type SubmitEvent,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useParams, useSearchParams } from "wouter";
import { Problem } from "@/core/drivers.ts";
import type { Machine, Operation } from "@/core/types.ts";
import { send } from "@/web/api.ts";
import { AppIcon } from "@/web/components/app-icon.tsx";
import { confirm } from "@/web/components/confirm.tsx";
import { EmptyState, ProblemNote } from "@/web/components/notes.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { Card, SectionCard } from "@/web/components/section-card.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { formatBytes } from "@/web/format.ts";
import { useDen } from "@/web/live.ts";
import { leaveFor, useLeaveQuestion } from "@/web/navigation.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";
import { appPath, installPath } from "@/web/paths.ts";
import { QuestionField, SelectField, TextField } from "./fields.tsx";
import {
  checkFields,
  type Fields,
  fillIn,
  type Mistakes,
  nameMistake,
  questionsFor,
  requestOf,
  servicesOf,
  sortMistakes,
  type Subject,
  type Typed,
} from "./form.ts";
import { canInstall, mistakesIn, useCatalog, useSite } from "./load.ts";
import { NotReady } from "./not-ready.tsx";
import { OwnFile } from "./own-file.tsx";
import { Review } from "./review.tsx";
import type {
  AnswerMistake,
  CatalogEntry,
  InstallForm,
  InstallPlan,
  InstallRequest,
} from "./shared.ts";

const above = installPath();
const back = { href: above, label: "Install app" };

export default function InstallScreen() {
  const { template: id } = useParams<{ template: string }>();
  const machines = useDen("machines");
  if (!machines) return <Waiting />;
  const hosts = machines.filter(canInstall);
  if (hosts.length === 0) {
    return (
      <>
        <PageHeader title="Install app" back={back} />
        <Card>
          <EmptyState title="No machine can install apps yet">
            <NotReady />
          </EmptyState>
        </Card>
      </>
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

function InstallPage({
  template,
  hosts,
}: {
  template?: CatalogEntry;
  hosts: Machine[];
}) {
  const [params] = useSearchParams();
  const [machineId, setMachineId] = useState(() => {
    const wanted = params.get("machine");
    const best =
      hosts.find(({ id }) => id === wanted) ??
      hosts.find(({ online }) => online !== false);
    return (best ?? hosts[0]!).id;
  });
  const machine = hosts.find(({ id }) => id === machineId);
  const { site, problem: siteProblem, reload } = useSite(machineId);

  const [typed, setTyped] = useState<Typed>({ answers: {} });
  /** What the den has asked for because the Compose file leaves it open. */
  const [missing, setMissing] = useState<string[]>([]);
  const [mistakes, setMistakes] = useState<Mistakes>({});
  const [problem, setProblem] = useState<string>();
  const [review, setReview] = useState<{
    request: InstallRequest;
    plan: InstallPlan;
  }>();
  const [isPending, setPending] = useState(false);
  const [started, setStarted] = useState<Operation>();

  const subject: Subject | undefined = site && {
    template,
    wantedName: params.get("name") ?? undefined,
    site,
    questions:
      template?.questions ?? questionsFor(missing, typed.compose ?? ""),
  };
  const fields = subject && fillIn(typed, subject);

  const form = useRef<HTMLFormElement>(null);
  const reviewButton = useRef<HTMLButtonElement>(null);
  /** What takes the focus once the form is on the page again. */
  const focusNext = useRef<"mistake" | "button">(undefined);
  useLayoutEffect(() => {
    if (!form.current || isPending || !focusNext.current) return;
    const wrong =
      focusNext.current === "mistake" &&
      form.current.querySelector<HTMLElement>("[aria-invalid=true]");
    focusNext.current = undefined;
    (wrong || reviewButton.current)?.focus();
  });

  function closeReview() {
    if (isPending) return;
    focusNext.current = "button";
    setProblem(undefined);
    setReview(undefined);
  }

  const isDirty =
    Object.keys(typed).length > 1 || Object.keys(typed.answers).length > 0;
  const isBack = useIsBack();
  useLeaveQuestion(
    (isDirty || review !== undefined) && !started,
    above,
    (leave) => {
      if (review && isBack()) return closeReview();
      if (!isDirty) return leave();
      confirm({
        title: "Discard this install?",
        action: "Discard install",
        destructive: true,
        run: async () => leave(),
      });
    },
  );
  useLeaveWhenKnown(started);

  function change(next: Partial<Omit<Fields, "answers">>) {
    setTyped((before) => ({ ...before, ...next }));
    forget(Object.keys(next));
    // The address follows the name, so what was wrong with it may be gone too.
    if ("name" in next && typed.address === undefined) forget(["address"]);
  }
  function answer(id: string, value: string) {
    setTyped((before) => ({
      ...before,
      answers: { ...before.answers, [id]: value },
    }));
    forget([id]);
  }
  function forget(fields: string[]) {
    setProblem(undefined);
    setMistakes((before) =>
      Object.fromEntries(
        Object.entries(before).filter(([field]) => !fields.includes(field)),
      ),
    );
  }
  function changeMachine(id: string) {
    setMachineId(id);
    // These belong to the other machine.
    setTyped(({ address: _, number: __, place: ___, ...rest }) => rest);
    setMistakes({});
    setProblem(undefined);
  }

  function showMistakes(found: AnswerMistake[], message?: string) {
    if (!subject) return;
    const compose = typed.compose ?? "";
    const asked = found
      .map(({ field }) => field)
      .filter((field) => /^\w+$/.test(field) && !ownNames.has(field));
    const all = [...new Set([...missing, ...asked])];
    const sorted = sortMistakes(found, {
      ...subject,
      questions: template?.questions ?? questionsFor(all, compose),
    });
    if (!template) setMissing(all);
    setMistakes(sorted.mistakes);
    setProblem(
      [message, ...sorted.unknown.map(({ text }) => text)]
        .filter(Boolean)
        .join(" ") || undefined,
    );
    setReview(undefined);
    focusNext.current = "mistake";
  }

  /** Asks for the plan and shows it. `message` says why there has to be another one. */
  async function plan(request: InstallRequest, message?: string) {
    try {
      const next = await send<InstallPlan>("/api/install/plan", request);
      setReview({ request, plan: next });
      setProblem(message);
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      const found = mistakesIn(error);
      if (found) return showMistakes(found, message);
      setReview(undefined);
      setProblem(error.message);
      focusNext.current = "button";
    }
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (!subject || !fields || isPending) return;
    setProblem(undefined);
    const wrong = checkFields(fields, subject);
    setMistakes(wrong);
    if (Object.keys(wrong).length > 0) {
      focusNext.current = "mistake";
      return;
    }
    setPending(true);
    await plan(requestOf(machineId, fields, subject)).finally(() =>
      setPending(false),
    );
  }

  async function install() {
    if (!review || isPending) return;
    const { request } = review;
    setPending(true);
    setProblem(undefined);
    try {
      const operation = await send<Operation>("/api/install/start", {
        ...request,
        plan: review.plan.id,
      });
      // The button stays as it is until the page of the app takes over.
      setStarted(operation);
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      const found = mistakesIn(error);
      if (found) showMistakes(found);
      // Something has changed since. The person looks at it again, with the reason above it.
      else if (error.status === 409) await plan(request, error.message);
      else setProblem(error.message);
      setPending(false);
    }
  }

  const title = template?.name ?? "your own app";
  // What a Compose file leaves open stands right below it.
  const questions = fields && subject && subject.questions.length > 0 && (
    <SectionCard title={template ? "Settings" : "Missing values"}>
      <div className="flex flex-col gap-4">
        {subject.questions.map((question) => (
          <QuestionField
            key={question.id}
            question={question}
            value={fields.answers[question.id]!}
            mistake={mistakes[question.id]}
            onChange={(value) => answer(question.id, value)}
          />
        ))}
      </div>
    </SectionCard>
  );
  return (
    <>
      <PageHeader
        title={`Install ${title}`}
        icon={
          template ? (
            <AppIcon name={template.name} src={template.icon} size="lg" />
          ) : (
            <span
              aria-hidden
              className="grid size-12 shrink-0 place-items-center rounded-xl bg-secondary text-muted-foreground"
            >
              <FileCodeIcon className="size-6" />
            </span>
          )
        }
        description={
          template && (
            <>
              <span className="mr-2">{template.description}</span>{" "}
              <a
                href={template.website}
                target="_blank"
                rel="noreferrer"
                className="whitespace-nowrap underline decoration-foreground/35 underline-offset-3 hover:decoration-current pointer-coarse:relative pointer-coarse:after:absolute pointer-coarse:after:-inset-x-2 pointer-coarse:after:-inset-y-3.5"
              >
                Website
                <ArrowUpRightIcon
                  aria-hidden
                  className="ml-0.5 inline size-3.5"
                />
                <span className="sr-only"> (opens in a new tab)</span>
              </a>
            </>
          )
        }
        back={back}
      />
      <div className="max-w-3xl">
        {review ? (
          <Review
            title={template?.name ?? review.request.name}
            machine={machine?.name ?? machineId}
            plan={review.plan}
            problem={problem}
            isPending={isPending}
            onBack={closeReview}
            onInstall={install}
          />
        ) : (
          <form ref={form} noValidate onSubmit={submit}>
            <fieldset
              disabled={isPending}
              className="flex min-w-0 flex-col gap-4"
            >
              {!template && (
                <OwnFile
                  text={typed.compose ?? ""}
                  mistake={mistakes.compose}
                  onChange={(compose) => change({ compose })}
                />
              )}
              {!template && questions}
              {!template && fields && servicesOf(fields.compose).length > 0 && (
                <OpensCard
                  fields={fields}
                  mistake={mistakes.opens}
                  onChange={change}
                />
              )}
              <PlaceCard
                hasAddress={template !== undefined || fields?.service !== ""}
                hosts={hosts}
                machineId={machineId}
                onMachine={changeMachine}
                site={site}
                fields={fields}
                mistakes={mistakes}
                onChange={change}
              />
              {!site && !siteProblem && <CardSkeleton cards={1} />}
              {!site && siteProblem && (
                <LoadProblem problem={siteProblem} onTryAgain={reload} />
              )}
              {site?.problem && <ProblemNote>{site.problem}</ProblemNote>}
              {fields && subject && !site?.problem && (
                <>
                  {template && questions}
                  <DataCard
                    site={subject.site}
                    fields={fields}
                    mistake={mistakes.place}
                    onChange={change}
                  />
                </>
              )}
            </fieldset>
            {problem && (
              <div role="alert" className="mt-4">
                <ProblemNote>{problem}</ProblemNote>
              </div>
            )}
            {fields && !site?.problem && (
              <div className="mt-4 flex justify-end">
                <Button
                  ref={reviewButton}
                  type="submit"
                  disabled={isPending}
                  focusableWhenDisabled
                  className="max-sm:grow"
                >
                  {isPending && <Spinner />}
                  Review install
                </Button>
              </div>
            )}
          </form>
        )}
      </div>
    </>
  );
}

type Part = {
  fields: Fields;
  onChange: (next: Partial<Omit<Fields, "answers">>) => void;
};

/** The machine, the name and the address. Without the answer of the machine, only the machine. */
function PlaceCard({
  hasAddress,
  hosts,
  machineId,
  onMachine,
  site,
  fields,
  mistakes,
  onChange,
}: Omit<Part, "fields"> & {
  /** Not for an app that nobody opens. */
  hasAddress: boolean;
  hosts: Machine[];
  machineId: string;
  onMachine: (id: string) => void;
  site?: InstallForm;
  fields?: Fields;
  mistakes: Mistakes;
}) {
  const isReady = site && fields && !site.problem;
  if (!isReady && hosts.length === 1) return null;
  return (
    <SectionCard
      title={
        !isReady
          ? "Where it runs"
          : hasAddress
            ? "Name and address"
            : hosts.length > 1
              ? "Machine and name"
              : "Name"
      }
    >
      <div className="flex flex-col gap-4">
        {hosts.length > 1 && (
          <SelectField
            label="Machine"
            value={machineId}
            onChange={onMachine}
            options={hosts.map(({ id, name }) => ({ value: id, label: name }))}
          />
        )}
        <p className="text-sm text-muted-foreground empty:hidden">
          <NotReady />
        </p>
        {isReady && (
          <>
            <TextField
              label="Name"
              value={fields.name}
              mistake={nameMistake(fields.name, site) ?? mistakes.name}
              maxLength={40}
              onChange={(name) => onChange({ name })}
            />
            {!hasAddress ? null : site.address === "name" ? (
              <TextField
                label="Address"
                inputMode="url"
                value={fields.address}
                mistake={mistakes.address}
                onChange={(address) => onChange({ address })}
              />
            ) : (
              <div className="grid grid-cols-[minmax(0,1fr)_6.5rem] items-start gap-2">
                <TextField
                  label="Address"
                  inputMode="url"
                  value={fields.address}
                  mistake={mistakes.address}
                  hint={
                    fields.address &&
                    fields.number &&
                    `Opens at ${fields.address}:${fields.number}`
                  }
                  onChange={(address) => onChange({ address })}
                />
                <TextField
                  label="Number"
                  inputMode="numeric"
                  maxLength={5}
                  placeholder="8080"
                  value={fields.number}
                  mistake={mistakes.number}
                  onChange={(number) => onChange({ number })}
                />
              </div>
            )}
          </>
        )}
      </div>
    </SectionCard>
  );
}

/** Which part of a Compose file people open. */
function OpensCard({ fields, mistake, onChange }: Part & { mistake?: string }) {
  const services = servicesOf(fields.compose);
  return (
    <SectionCard title="Opening the app">
      <div className="flex flex-col gap-4">
        <SelectField
          label="Service to open"
          value={fields.service}
          onChange={(service) => onChange({ service, opens: undefined })}
          options={[
            ...services.map(({ name }) => ({ value: name, label: name })),
            { value: "", label: "None, it runs in the background" },
          ]}
        />
        {fields.service !== "" && (
          <TextField
            label="Listens on"
            hint="The number inside the app, for example 3000"
            inputMode="numeric"
            maxLength={5}
            value={fields.opens}
            mistake={mistake}
            onChange={(opens) => onChange({ opens })}
          />
        )}
      </div>
    </SectionCard>
  );
}

/** Where the data goes, unless there is only one place for it. */
function DataCard({
  site: { places },
  fields,
  mistake,
  onChange,
}: Part & { site: InstallForm; mistake?: string }) {
  if (places.length === 1) return null;
  return (
    <SectionCard title="Data">
      {places.length === 0 ? (
        <TextField
          label="Folder for its data"
          placeholder="/srv/apps"
          value={fields.place}
          mistake={mistake}
          onChange={(place) => onChange({ place })}
        />
      ) : (
        <SelectField
          label="Folder for its data"
          value={fields.place}
          mistake={mistake}
          onChange={(place) => onChange({ place })}
          options={places.map(({ id, path, freeBytes }) => ({
            value: id,
            label:
              freeBytes === undefined
                ? path
                : `${path} (${formatBytes(freeBytes)} free)`,
          }))}
        />
      )}
    </SectionCard>
  );
}

/** Mistakes in these are never about a value that a Compose file leaves open. */
const ownNames = new Set(
  "machine name template compose answers address number opens place".split(" "),
);

/** Tells a step back in the history from a link while someone is asked whether to leave. */
function useIsBack() {
  const isBack = useRef(false);
  useEffect(() => {
    const note = () => {
      isBack.current = true;
      setTimeout(() => {
        isBack.current = false;
      });
    };
    addEventListener("popstate", note, { capture: true });
    return () => removeEventListener("popstate", note, { capture: true });
  }, []);
  return () => isBack.current;
}

/** The answer to a request can be faster than the live state, and the next page needs that. */
function useLeaveWhenKnown(operation: Operation | undefined) {
  const id = operation?.target.id;
  const installs = useDen("installs");
  const apps = useDen("apps");
  const isKnown =
    installs?.some((one) => one.id === id) ||
    apps?.some((one) => one.id === id);
  useEffect(() => {
    if (!id) return;
    const timer = setTimeout(() => leaveFor(appPath(id)), isKnown ? 0 : 3000);
    return () => clearTimeout(timer);
  }, [id, isKnown]);
}
