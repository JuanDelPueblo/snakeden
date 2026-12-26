import { cn } from "cn";
import { LaptopIcon } from "lucide-react";
import {
  type SubmitEvent,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useSearchParams } from "wouter";
import { Problem } from "@/core/drivers.ts";
import type { KeyRights } from "@/core/key-text.ts";
import type { CommandKey } from "@/core/keys.ts";
import { load, send } from "@/web/api.ts";
import { Command } from "@/web/components/command.tsx";
import { confirm } from "@/web/components/confirm.tsx";
import { List, ListRow } from "@/web/components/list.tsx";
import { EmptyState, ProblemNote } from "@/web/components/notes.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { Input } from "@/web/components/ui/input.tsx";
import { toast } from "@/web/components/ui/toast.tsx";
import { useLive } from "@/web/live.ts";
import type { CommandLine, WaitingComputer } from "./shared.ts";

const rightsWords: Record<KeyRights, { title: string; detail: string }> = {
  look: {
    title: "Can only look",
    detail: "Sees what you see here, with logs and backups",
  },
  change: {
    title: "Can also make changes",
    detail: "Starts, updates and restores apps, and more",
  },
};

/** Lets other computers use SnakeDen from a terminal. */
export default function CommandLineScreen() {
  const connected = useLive("connected");
  const [state, setState] = useState<CommandLine>();
  const [problem, setProblem] = useState<string>();
  const [search] = useSearchParams();
  // A code comes from a computer that has the program already. It leaves the address before the visit ends.
  const [hasCode] = useState(() => search.has("code"));
  const isNew = state?.keys.length === 0 && !hasCode;
  const setUp = state && <SetUpCard commandLine={state} />;

  const reload = useCallback(async () => {
    try {
      setState(await load<CommandLine>("/api/keys"));
      setProblem(undefined);
    } catch (error) {
      setProblem(messageOf(error));
    }
  }, []);
  useEffect(() => {
    if (connected) void reload();
  }, [connected, reload]);

  return (
    <>
      <PageHeader
        title="Command line"
        description="Use SnakeDen from a terminal on another computer."
        back={{ href: "/settings/access", label: "Access" }}
      />
      <div className="flex max-w-2xl flex-col gap-4">
        {problem && (
          <ProblemNote
            action={
              <Button variant="outline" size="sm" onClick={reload}>
                Try again
              </Button>
            }
          >
            {problem}
          </ProblemNote>
        )}
        {isNew && setUp}
        {/* It would jump down when the other card comes. */}
        {(state || problem || hasCode) && <AllowCard onAllow={reload} />}
        <SectionCard title="Computers" padded={false}>
          {!state && !problem && <ListSkeleton rows={1} />}
          {state?.keys.length === 0 && (
            <EmptyState icon={<LaptopIcon />} title="No computers yet" />
          )}
          <List>
            {state?.keys.map((key) => (
              <KeyRow key={key.id} computer={key} onChange={reload} />
            ))}
          </List>
        </SectionCard>
        {!isNew && setUp}
      </div>
    </>
  );
}

function SetUpCard({
  commandLine: { install, logIn },
}: {
  commandLine: CommandLine;
}) {
  return (
    <SectionCard title="Set up a computer" description="For Linux">
      <div className="flex flex-col gap-5">
        <Command command={install} name="Install command">
          Install the program on Linux.
        </Command>
        <Command command={logIn} name="Login command">
          Log in to get a code for this page.
        </Command>
      </div>
    </SectionCard>
  );
}

/** Finds the computer behind a code, and asks what it may do. */
function AllowCard({ onAllow }: { onAllow: () => Promise<void> }) {
  const [search, setSearch] = useSearchParams();
  const given = search.get("code");
  const [code, setCode] = useState(given ?? "");
  const [waiting, setWaiting] = useState<WaitingComputer>();
  const [problem, setProblem] = useState<string>();
  const [pending, setPending] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const problemId = useId();
  const hintId = useId();

  const find = useCallback(async (code: string) => {
    setPending(true);
    setProblem(undefined);
    try {
      setWaiting(await send<WaitingComputer>("/api/keys/find", { code }));
    } catch (error) {
      setProblem(messageOf(error));
    } finally {
      setPending(false);
    }
  }, []);
  useEffect(() => {
    // Both the field and the question that had its place can end up with a problem.
    if (problem) field.current?.focus();
  }, [problem]);
  // The computer has shown an address with its code in it.
  useEffect(() => {
    if (given) void find(given);
  }, [given, find]);

  function finish() {
    setWaiting(undefined);
    setCode("");
    setSearch({}, { replace: true });
  }

  if (waiting) {
    return (
      <Agreement
        computer={waiting}
        onLost={(problem) => {
          finish();
          setProblem(problem);
        }}
        onEnd={async (isAllowed) => {
          finish();
          if (isAllowed) await onAllow();
        }}
      />
    );
  }
  return (
    <SectionCard title="Log in a computer">
      <form
        onSubmit={(event: SubmitEvent) => {
          event.preventDefault();
          void find(code);
        }}
      >
        <label htmlFor={`${problemId}-code`} className="font-medium">
          Code
        </label>
        <p id={hintId} className="mb-1.5 text-muted-foreground">
          "snakeden login" shows it on the computer.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <Input
            ref={field}
            id={`${problemId}-code`}
            value={code}
            maxLength={20}
            required
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            className="w-44 font-mono uppercase"
            aria-invalid={problem ? true : undefined}
            aria-describedby={problem ? `${problemId} ${hintId}` : hintId}
            onChange={({ target }) => {
              setCode(target.value);
              setProblem(undefined);
            }}
          />
          <Button
            type="submit"
            disabled={pending || code.trim() === ""}
            focusableWhenDisabled
          >
            {pending && <Spinner />}
            Check code
          </Button>
        </div>
        {problem && (
          <p id={problemId} role="alert" className="mt-1.5 text-destructive">
            {problem}
          </p>
        )}
      </form>
    </SectionCard>
  );
}

function Agreement({
  computer: { code, name },
  onEnd,
  onLost,
}: {
  computer: WaitingComputer;
  /** The computer doesn't wait anymore. */
  onLost: (problem: string) => void;
  onEnd: (isAllowed: boolean) => Promise<void>;
}) {
  const [rights, setRights] = useState<KeyRights>("look");
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string>();
  const first = useRef<HTMLInputElement>(null);
  // The field for the code is gone.
  useEffect(() => first.current?.focus(), []);

  async function decide(isAllowed: boolean) {
    setPending(true);
    setProblem(undefined);
    try {
      if (isAllowed) await send("/api/keys/allow", { code, rights });
      else await send("/api/keys/refuse", { code });
      toast.add({
        type: "success",
        title: isAllowed
          ? `${name} can use SnakeDen now`
          : `${name} was refused`,
      });
      await onEnd(isAllowed);
    } catch (error) {
      const message = messageOf(error);
      // The code has ended, so there is nothing left to agree to.
      if (error instanceof Problem && error.status === 404) {
        return onLost(message);
      }
      setProblem(message);
      setPending(false);
    }
  }

  return (
    <SectionCard title={`Allow ${name}?`}>
      <div className="flex flex-col gap-4">
        <p>
          Only go on if you have just run "snakeden login" on it, and if it
          shows this code:
        </p>
        <p className="rounded-lg bg-muted px-3 py-2.5 text-center font-mono text-xl font-semibold tracking-widest">
          {code}
        </p>
        <fieldset className="grid gap-2 @lg:grid-cols-2">
          <legend className="mb-1.5 font-medium">Rights</legend>
          {(Object.keys(rightsWords) as KeyRights[]).map((one) => (
            <label
              key={one}
              className={cn(
                "flex min-h-14 cursor-pointer flex-col justify-center rounded-xl border px-3 py-2.5 transition-colors hover:bg-muted/60 has-checked:border-primary has-checked:bg-primary/8 has-focus-visible:ring-3 has-focus-visible:ring-ring/50",
                "forced-colors:has-checked:outline-2",
              )}
            >
              <input
                ref={one === "look" ? first : undefined}
                type="radio"
                name="rights"
                className="sr-only"
                checked={rights === one}
                onChange={() => setRights(one)}
              />
              <span className="font-medium">{rightsWords[one].title}</span>
              <span className="text-muted-foreground">
                {rightsWords[one].detail}
              </span>
            </label>
          ))}
        </fieldset>
        {problem && (
          <div role="alert">
            <ProblemNote>{problem}</ProblemNote>
          </div>
        )}
        <div className="flex flex-wrap gap-3">
          <Button
            disabled={pending}
            focusableWhenDisabled
            onClick={() => decide(true)}
          >
            {pending && <Spinner />}
            Allow computer
          </Button>
          <Button
            variant="outline"
            disabled={pending}
            focusableWhenDisabled
            onClick={() => decide(false)}
          >
            Refuse computer
          </Button>
        </div>
      </div>
    </SectionCard>
  );
}

function KeyRow({
  computer: { id, name, rights, addedAt, usedAt },
  onChange,
}: {
  computer: CommandKey;
  onChange: () => Promise<void>;
}) {
  return (
    <ListRow
      icon={
        <LaptopIcon
          aria-hidden
          className="size-5 shrink-0 text-muted-foreground"
        />
      }
      title={name}
      detail={
        <>
          <span className="block">{rightsWords[rights].title}</span>
          <span className="block">
            Added <RelativeTime at={addedAt} />,{" "}
            {usedAt ? (
              <>
                last used <RelativeTime at={usedAt} />
              </>
            ) : (
              "not used yet"
            )}
          </span>
        </>
      }
      actions={
        <Button
          variant="outline"
          aria-label={`Remove key of ${name}`}
          onClick={() =>
            confirm({
              title: `Remove the key of ${name}?`,
              description:
                "The computer can't use SnakeDen until you log in there again.",
              action: "Remove key",
              destructive: true,
              async run() {
                await send("/api/keys/remove", { id });
                await onChange();
              },
            })
          }
        >
          Remove key
        </Button>
      }
    />
  );
}

function messageOf(error: unknown): string {
  if (error instanceof Problem) return error.message;
  throw error;
}
