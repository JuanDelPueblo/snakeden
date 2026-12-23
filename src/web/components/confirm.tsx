import { type ReactNode, useState, useSyncExternalStore } from "react";
import { Problem } from "@/core/drivers.ts";
import { ProblemNote } from "@/web/components/notes.tsx";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/web/components/ui/alert-dialog.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { useCloseOnBack } from "@/web/navigation.ts";
import { Spinner } from "@/web/components/spinner.tsx";

type Question = {
  /** A question, for example "Stop Jellyfin?" */
  title: string;
  /** Only for what can't be undone, or for what else the action changes. */
  description?: string;
  /** What it is about in detail, such as a list of things that get removed. */
  details?: ReactNode;
  /** What the button does, for example "Stop app". */
  action: string;
  /** Set this for what stops or deletes something. */
  destructive?: boolean;
  /**
   * The dialog waits for this and closes. When it throws a `Problem`, the dialog stays open and shows
   * it. Pass a plain `send`, not the `run` of `useAction`.
   */
  run: () => Promise<unknown>;
  /**
   * What gets the focus afterwards when the button that has asked is gone. Undefined for that button, for
   * example because the person said no.
   */
  focusAfter?: () => HTMLElement | null | undefined;
};

let question: Question | undefined;
let listener = () => {};

/** Asks before doing something. Works from anywhere, the shell shows the dialog. */
export function confirm(next: Question) {
  question = next;
  listener();
}

function subscribe(next: () => void) {
  listener = next;
  return () => {
    listener = () => {};
    // The session has ended. After the next login, nobody remembers the question.
    question = undefined;
  };
}

export function ConfirmDialog() {
  const current = useSyncExternalStore(subscribe, () => question);
  // The dialog keeps its text while it fades out.
  const [last, setLast] = useState(current);
  if (current && current !== last) setLast(current);
  const [pending, setPending] = useState(false);
  const [problem, setProblem] = useState<string>();

  function close() {
    question = undefined;
    setProblem(undefined);
    listener();
  }

  useCloseOnBack(current !== undefined, () => {
    if (!pending) close();
  });

  async function run() {
    if (!current) return;
    setPending(true);
    setProblem(undefined);
    try {
      await current.run();
      close();
    } catch (error) {
      if (!(error instanceof Problem)) throw error;
      setProblem(error.message);
    } finally {
      setPending(false);
    }
  }

  return (
    <AlertDialog
      open={current !== undefined}
      onOpenChange={(open) => {
        if (!open && !pending) close();
      }}
    >
      <AlertDialogContent finalFocus={() => last?.focusAfter?.() ?? true}>
        <AlertDialogHeader>
          <AlertDialogTitle>{last?.title}</AlertDialogTitle>
          {last?.description && (
            <AlertDialogDescription>{last.description}</AlertDialogDescription>
          )}
        </AlertDialogHeader>
        {last?.details && (
          // The keyboard can scroll it only when it takes the focus.
          <div
            tabIndex={0}
            className="-mx-4 max-h-[50dvh] overflow-y-auto overscroll-contain px-4 outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            {last.details}
          </div>
        )}
        {problem && (
          <div role="alert">
            <ProblemNote>{problem}</ProblemNote>
          </div>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
          <Button
            variant={last?.destructive ? "destructive" : "default"}
            disabled={pending}
            focusableWhenDisabled
            onClick={run}
          >
            {pending && <Spinner />}
            {last?.action}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
