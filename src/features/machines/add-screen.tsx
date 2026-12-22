import { CircleCheckIcon, CopyIcon } from "lucide-react";
import {
  type ReactNode,
  type SubmitEvent,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { Link, useSearchParams } from "wouter";
import { Problem } from "@/core/drivers.ts";
import type { Invitation } from "@/core/machine-care.ts";
import { machineIdOf } from "@/core/machine-list.ts";
import type { Machine } from "@/core/types.ts";
import { send } from "@/web/api.ts";
import { ProblemNote } from "@/web/components/notes.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { useNow } from "@/web/components/relative-time.tsx";
import { Card, SectionCard } from "@/web/components/section-card.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button, buttonVariants } from "@/web/components/ui/button.tsx";
import { Input } from "@/web/components/ui/input.tsx";
import { toast } from "@/web/components/ui/toast.tsx";
import { formatTime } from "@/web/format.ts";
import { useDen } from "@/web/live.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";
import { machinePath } from "@/web/paths.ts";

/**
 * Adds a machine, or gives one from the list what it can't do yet. The address keeps who it is about, so
 * that a reload finds the way back. Only the command itself is gone then, because it holds a secret.
 */
export default function AddMachineScreen() {
  const [search] = useSearchParams();
  const id = search.get("machine");
  return id === null ? <AddMachine /> : <SetUpMachine key={id} id={id} />;
}

function AddMachine() {
  const [search, setSearch] = useSearchParams();
  const asked = search.get("name") ?? "";
  const [name, setName] = useState(asked);
  const { invitation, problem, pending, invite, clear } = useInvitation();
  const field = useRef<HTMLInputElement>(null);
  const problemId = useId();
  const machines = useDen("machines");
  const joined = machines?.find(
    (one) => one.joined && asked !== "" && one.id === machineIdOf(asked),
  );

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    const made = await invite({ name });
    if (made) setSearch({ name: made.name }, { replace: true });
    else field.current?.focus();
  }

  return (
    <Page
      title="Add machine"
      description="It has to run Debian."
      back={{ href: "/machines", label: "Machines" }}
    >
      {joined ? (
        <Done
          machine={joined}
          title={`${joined.name} has joined`}
          appsProblem={invitation?.appsProblem}
        />
      ) : invitation ? (
        <Command
          invitation={invitation}
          renew={() => invite({ name: invitation.name })}
          problem={problem}
          pending={pending}
          action={
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                clear();
                // The field is there after the next drawing.
                setTimeout(() => field.current?.focus());
              }}
            >
              Change name
            </Button>
          }
        />
      ) : (
        <Card className="p-4">
          <form onSubmit={submit} className="flex flex-col items-start gap-4">
            <div className="w-full">
              <label>
                <span className="mb-1.5 block font-medium">Name</span>
                <Input
                  ref={field}
                  value={name}
                  maxLength={60}
                  required
                  autoComplete="off"
                  aria-invalid={problem ? true : undefined}
                  aria-describedby={problem ? problemId : undefined}
                  onChange={({ target }) => {
                    setName(target.value);
                    clear();
                  }}
                />
              </label>
              {problem && (
                <p
                  id={problemId}
                  role="alert"
                  className="mt-1.5 text-destructive"
                >
                  {problem}
                </p>
              )}
            </div>
            <Button
              type="submit"
              disabled={pending || name.trim() === ""}
              focusableWhenDisabled
            >
              {pending && <Spinner />}
              Get command
            </Button>
          </form>
        </Card>
      )}
    </Page>
  );
}

function SetUpMachine({ id }: { id: string }) {
  const machines = useDen("machines");
  const machine = machines?.find((one) => one.id === id);
  const { invitation, problem, pending, invite } = useInvitation();
  const isForApps = machine?.canGetApps && !machine.canGetHelper;
  // Once the apps are there, the reason for this page is gone.
  const [wasForApps, setWasForApps] = useState(false);
  if (isForApps && !wasForApps) setWasForApps(true);
  if (machines && !machine) {
    return (
      <NotFoundScreen
        title="Machine not found"
        back={{ href: "/machines", label: "Go to Machines" }}
      />
    );
  }
  return (
    <Page
      title={machine ? `Set up ${machine.name}` : "Set up machine"}
      description={
        wasForApps
          ? "You can then run apps on it."
          : "You can then see its disks, install updates and restart it."
      }
      back={{ href: machinePath(id), label: machine?.name ?? "Machine" }}
    >
      {!machine ? (
        <CardSkeleton cards={1} />
      ) : machine.system && !machine.canGetHelper && !isForApps ? (
        <Done machine={machine} title={`${machine.name} is set up`} />
      ) : invitation ? (
        <Command
          invitation={invitation}
          renew={() => invite({ id })}
          problem={problem}
          pending={pending}
        />
      ) : (
        <Card className="flex flex-col items-start gap-3 p-4">
          {machine.canGetHelper || isForApps ? (
            <>
              <p>It takes one command on the machine.</p>
              <Button
                disabled={pending}
                focusableWhenDisabled
                onClick={() => invite({ id })}
              >
                {pending && <Spinner />}
                Get command
              </Button>
            </>
          ) : (
            <p>{machine.name} can't be set up here.</p>
          )}
          {problem && (
            <div role="alert">
              <ProblemNote>{problem}</ProblemNote>
            </div>
          )}
        </Card>
      )}
    </Page>
  );
}

function Page({
  children,
  ...header
}: {
  title: string;
  description: string;
  back: { href: string; label: string };
  children: ReactNode;
}) {
  return (
    <>
      <PageHeader {...header} />
      <div className="max-w-2xl">{children}</div>
    </>
  );
}

function useInvitation() {
  const [invitation, setInvitation] = useState<Invitation>();
  const [problem, setProblem] = useState<string>();
  const [pending, setPending] = useState(false);

  async function invite(machine: { name: string } | { id: string }) {
    setPending(true);
    setProblem(undefined);
    try {
      const made = await send<Invitation>("/api/machines/invite", machine);
      setInvitation(made);
      return made;
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      setProblem(error.message);
      return undefined;
    } finally {
      setPending(false);
    }
  }
  function clear() {
    setInvitation(undefined);
    setProblem(undefined);
  }
  return { invitation, problem, pending, invite, clear };
}

/** What to paste on the machine, until it has done so or the time is over. */
function Command({
  invitation: { name, command, expiresAt, appsProblem },
  renew,
  problem,
  pending,
  action,
}: {
  invitation: Invitation;
  renew: () => void;
  problem?: string;
  pending: boolean;
  action?: ReactNode;
}) {
  const isOver = useNow() >= Date.parse(expiresAt);
  const copyButton = useRef<HTMLButtonElement>(null);
  const instruction = useId();
  // The button that made the command is gone.
  useEffect(() => {
    if (!isOver) copyButton.current?.focus();
  }, [command, isOver]);

  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      toast.add({ type: "success", title: "Command copied" });
    } catch {
      toast.add({
        type: "error",
        title: "Couldn't copy the command. Select it and copy it yourself.",
      });
    }
  }

  return (
    <SectionCard title={name} action={action}>
      {isOver ? (
        <div className="flex flex-col items-start gap-3">
          <p role="status">The command doesn't work anymore.</p>
          <Button disabled={pending} focusableWhenDisabled onClick={renew}>
            {pending && <Spinner />}
            Get new command
          </Button>
          {problem && (
            <div role="alert">
              <ProblemNote>{problem}</ProblemNote>
            </div>
          )}
        </div>
      ) : (
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-3">
            <p id={instruction}>
              Open a terminal on the machine and paste this:
            </p>
            <code className="block rounded-lg bg-muted px-3 py-2.5 font-mono text-[0.8125rem] leading-relaxed [overflow-wrap:anywhere] select-all">
              {command}
            </code>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <Button
                ref={copyButton}
                aria-describedby={instruction}
                onClick={copy}
              >
                <CopyIcon />
                Copy command
              </Button>
              <p className="text-muted-foreground">
                Works once, until {formatTime(expiresAt)}
              </p>
            </div>
          </div>
          {appsProblem && (
            <ProblemNote title={`${name} won't be able to run apps`}>
              {appsProblem}
            </ProblemNote>
          )}
          <p
            role="status"
            className="flex items-center gap-2 border-t pt-4 text-muted-foreground"
          >
            <Spinner />
            Waiting for {name}
          </p>
        </div>
      )}
    </SectionCard>
  );
}

function Done({
  machine: { id, name },
  title,
  appsProblem,
}: {
  machine: Machine;
  title: string;
  appsProblem?: string;
}) {
  const link = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    // Whoever has gone on to something else, such as the search, stays there.
    if (document.activeElement === document.body) link.current?.focus();
  }, []);
  return (
    <Card className="flex flex-col items-start gap-4 p-4">
      <p role="status" className="flex items-start gap-2 font-medium">
        <CircleCheckIcon
          aria-hidden
          className="mt-0.5 size-4 shrink-0 text-primary"
        />
        <span className="min-w-0 [overflow-wrap:anywhere]">{title}</span>
      </p>
      {appsProblem && (
        <ProblemNote title={`${name} can't run apps yet`}>
          {appsProblem}
        </ProblemNote>
      )}
      <Link ref={link} href={machinePath(id)} className={buttonVariants()}>
        <span className="truncate">Open {name}</span>
      </Link>
    </Card>
  );
}
