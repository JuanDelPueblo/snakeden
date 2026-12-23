import { KeyRoundIcon } from "lucide-react";
import { type SubmitEvent, useId, useState } from "react";
import { cn } from "cn";
import type { ConnectionToken } from "@/core/drivers.ts";
import { Problem } from "@/core/drivers.ts";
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
  isBusy,
}: {
  page: ConnectionPage;
  onReplace: (token: ConnectionToken) => void;
  isBusy: boolean;
}) {
  return (
    <SectionCard title={tokens.length === 1 ? "Token" : "Tokens"}>
      <div className="flex flex-col gap-5">
        {refusedAt && (
          <ProblemNote>
            Couldn't save on {formatFullDay(refusedAt)}, because the token isn't
            allowed to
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
  token: { name, about, endsAt },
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

/** Asks for a new token. The den tests it before it takes the place of the old one. */
export function ReplaceDialog({
  connection,
  token,
  onClose,
}: {
  /** The id of the connection. */
  connection: string;
  token: ConnectionToken | undefined;
  onClose: () => void;
}) {
  const id = useId();
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string>();
  // The dialog keeps its text while it fades out.
  const [shown, setShown] = useState(token);
  if (token && token !== shown) setShown(token);
  function close() {
    if (pending) return;
    setProblem(undefined);
    onClose();
  }
  useCloseOnBack(token !== undefined, close);

  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = String(new FormData(event.currentTarget).get("token"));
    setPending(true);
    setProblem(undefined);
    try {
      const name = token!.name;
      await send("/api/connections/replace-token", {
        ...{ id: connection, name, value },
      });
      onClose();
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      setProblem(error.message);
    } finally {
      setPending(false);
    }
  }

  return (
    <Dialog
      open={token !== undefined}
      onOpenChange={(open) => !open && close()}
    >
      <DialogContent showCloseButton={false}>
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Replace {shown?.name}</DialogTitle>
            <DialogDescription>
              SnakeDen tests the new token, then restarts with it.
            </DialogDescription>
          </DialogHeader>
          <div className="grid gap-1.5">
            <Label htmlFor={`${id}-token`}>New token</Label>
            <Input
              id={`${id}-token`}
              name="token"
              type="password"
              autoComplete="off"
              spellCheck={false}
              required
              aria-invalid={problem !== undefined}
              aria-describedby={problem && `${id}-problem`}
            />
            {shown?.newAt && (
              <p>
                <a
                  href={shown.newAt.url}
                  target="_blank"
                  rel="noreferrer"
                  className="underline decoration-border underline-offset-4 hover:decoration-current"
                >
                  {shown.newAt.label} on {new URL(shown.newAt.url).host}
                  <span className="sr-only"> (opens in a new tab)</span>
                </a>
              </p>
            )}
          </div>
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
              Replace token
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
