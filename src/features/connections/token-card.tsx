import { KeyRoundIcon } from "lucide-react";
import { type SubmitEvent, useId, useState } from "react";
import { cn } from "cn";
import { type ConnectionToken, Problem } from "@/core/drivers.ts";
import type { App } from "@/core/types.ts";
import { OtherChangesNote } from "@/features/apps/updates.tsx";
import { send } from "@/web/api.ts";
import { ProblemNote } from "@/web/components/notes.tsx";
import { useNow } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/web/components/ui/dialog.tsx";
import { Input } from "@/web/components/ui/input.tsx";
import { Label } from "@/web/components/ui/label.tsx";
import { formatFullDay } from "@/web/format.ts";
import { useCloseOnBack } from "@/web/navigation.ts";
import type { ConnectionPage } from "./shared.ts";

const day = 24 * 60 * 60_000;

export function TokenCard({
  page: { tokens, tokenApp, tokenNote, refusedAt },
  onReplace,
  onSave,
  isBusy,
}: {
  page: ConnectionPage;
  onReplace: (token: ConnectionToken) => void;
  /** Tries once more to save what is in use already. */
  onSave: () => void;
  isBusy: boolean;
}) {
  const unsaved = tokens.filter(({ isUnsaved }) => isUnsaved);
  return (
    <SectionCard title={tokens.length === 1 ? "Token" : "Tokens"}>
      <div className="flex flex-col gap-5">
        {refusedAt && (
          <ProblemNote>
            Couldn't save on {formatFullDay(refusedAt)}, because the token isn't
            allowed to
          </ProblemNote>
        )}
        {unsaved.length > 0 && !isBusy && (
          <ProblemNote
            title="Not saved yet"
            action={
              <Button size="sm" variant="outline" onClick={onSave}>
                Try again
              </Button>
            }
          >
            The next restart of SnakeDen brings the old{" "}
            {unsaved.length > 1 ? "tokens" : "token"} back.
          </ProblemNote>
        )}
        {tokens.map((token) => (
          <TokenLine
            key={token.name}
            token={token}
            action={
              tokenApp &&
              token.newAt && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={isBusy}
                  onClick={() => onReplace(token)}
                >
                  Replace token
                  <span className="sr-only"> {token.name}</span>
                </Button>
              )
            }
          />
        ))}
        {tokenNote && <p className="text-muted-foreground">{tokenNote}</p>}
      </div>
    </SectionCard>
  );
}

function TokenLine({
  token: { name, about, endsAt, isRefused },
  action,
}: {
  token: ConnectionToken;
  action?: React.ReactNode;
}) {
  const now = useNow();
  const days = endsAt && Math.ceil((Date.parse(endsAt) - now) / day);
  const isSoon = typeof days === "number" && days <= 14;
  return (
    <div className="flex items-start gap-3">
      <KeyRoundIcon
        aria-hidden
        className="mt-0.5 size-4 shrink-0 text-muted-foreground"
      />
      <div className="flex min-w-0 grow flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 grow basis-56">
          <p className="font-medium [overflow-wrap:anywhere]">{name}</p>
          <p className="text-muted-foreground">{about}</p>
          {isRefused && !(isSoon && days <= 0) && (
            <p className="font-medium text-warning">Doesn't work anymore</p>
          )}
          {endsAt && (
            <p
              className={cn(
                isSoon ? "font-medium text-warning" : "text-muted-foreground",
              )}
            >
              {isSoon && days <= 0
                ? `Ended on ${formatFullDay(endsAt)}`
                : `Ends on ${formatFullDay(endsAt)}${isSoon ? `, in ${days} ${days === 1 ? "day" : "days"}` : ""}`}
            </p>
          )}
        </div>
        {action}
      </div>
    </div>
  );
}

/** What the dialog is open for. Without a name, it saves what is in use already. */
export type Replacing = { name?: string };

/** Asks for new tokens. The den tests them before they take the place of the old ones. */
export function ReplaceDialog({
  connection,
  tokens,
  app,
  replacing,
  onFailed,
  onClose,
}: {
  /** The id of the connection. */
  connection: string;
  tokens: ConnectionToken[];
  /** The den itself. Its settings have the tokens. */
  app: App | undefined;
  replacing: Replacing | undefined;
  /** The den may know more about the other token then. */
  onFailed: () => void;
  onClose: () => void;
}) {
  const id = useId();
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string>();
  // The dialog keeps its text while it fades out.
  const [shown, setShown] = useState<ConnectionToken[]>([]);
  const [opened, setOpened] = useState(replacing);
  const isNew = replacing !== undefined && replacing !== opened;
  if (isNew) setOpened(replacing);
  // One that doesn't work anymore has to be replaced along with the other.
  const wanted = tokens.filter(
    ({ name, newAt, isRefused }) =>
      replacing?.name &&
      newAt &&
      (isRefused ||
        name === replacing.name ||
        (!isNew && shown.some(isCalled(name)))),
  );
  if (replacing && namesOf(wanted) !== namesOf(shown)) setShown(wanted);
  const otherChanges = app?.settingsInGit?.otherChanges;
  const title =
    shown.length === 0
      ? "Save the tokens"
      : shown.length > 1
        ? "Replace both tokens"
        : `Replace ${shown[0]!.name}`;
  function close() {
    if (pending) return;
    setProblem(undefined);
    onClose();
  }
  useCloseOnBack(replacing !== undefined, close);

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setPending(true);
    setProblem(undefined);
    try {
      await saveTokens(connection, app, form);
      onClose();
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      setProblem(error.message);
      onFailed();
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog
      open={replacing !== undefined}
      onOpenChange={(open) => !open && close()}
    >
      <DialogContent showCloseButton={false}>
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>
              {shown.length > 1
                ? "SnakeDen tests the new tokens, then restarts with them."
                : shown.length === 1
                  ? "SnakeDen tests the new token, then restarts with it."
                  : "SnakeDen restarts after that."}
            </DialogDescription>
          </DialogHeader>
          {shown.map(({ name, newAt }) => (
            <div key={name} className="grid gap-1.5">
              <Label htmlFor={`${id}-${name}`}>
                {shown.length > 1 ? `New ${name}` : "New token"}
              </Label>
              <Input
                id={`${id}-${name}`}
                name={name}
                type="password"
                autoComplete="off"
                spellCheck={false}
                required
                aria-invalid={problem !== undefined}
                aria-describedby={problem && `${id}-problem`}
              />
              {newAt && (
                <p>
                  <a
                    href={newAt.url}
                    target="_blank"
                    rel="noreferrer"
                    className="underline decoration-border underline-offset-4 hover:decoration-current"
                  >
                    {newAt.label} on {new URL(newAt.url).host}
                    <span className="sr-only">
                      {" "}
                      for {name} (opens in a new tab)
                    </span>
                  </a>
                </p>
              )}
            </div>
          ))}
          {otherChanges && (
            <OtherChangesNote changes={otherChanges} className="min-w-0" />
          )}
          {problem && (
            <p
              id={`${id}-problem`}
              role="alert"
              className="text-destructive [overflow-wrap:anywhere]"
            >
              {problem}
            </p>
          )}
          <DialogFooter>
            <DialogClose
              render={<Button variant="outline" disabled={pending} />}
            >
              Cancel
            </DialogClose>
            <Button type="submit" disabled={pending} focusableWhenDisabled>
              {pending && <Spinner />}
              {shown.length === 1
                ? "Replace token"
                : shown.length > 1
                  ? "Replace tokens"
                  : "Save tokens"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

const isCalled = (name: string) => (one: ConnectionToken) => one.name === name;
const namesOf = (tokens: ConnectionToken[]) =>
  tokens.map(({ name }) => name).join();

/** Each field has the name of its token. The answer comes once the new ones are tested and encrypted. */
const saveTokens = (
  connection: string,
  app: App | undefined,
  form = new FormData(),
) =>
  send("/api/connections/replace-token", {
    id: connection,
    tokens: [...form].map(([name, value]) => ({ name, value: String(value) })),
    // What the dialog has shown.
    otherChanges: app?.settingsInGit?.otherChanges?.id,
  });
