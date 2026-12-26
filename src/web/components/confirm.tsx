import {
  type ReactNode,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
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
  const details = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (problem || current) details.current?.scrollTo(0, 0);
  }, [current, problem]);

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
      <AlertDialogContent
        className="flex flex-col gap-3 [overflow-wrap:anywhere]"
        finalFocus={() => last?.focusAfter?.() ?? true}
      >
        <AlertDialogHeader className="shrink-0">
          <AlertDialogTitle>{last?.title}</AlertDialogTitle>
        </AlertDialogHeader>
        {(last?.description || last?.details || problem) && (
          // On a short screen, scroll the details while the question and both actions stay visible.
          <div
            ref={details}
            tabIndex={last?.details ? 0 : undefined}
            className="confirmation-details -mx-4 flex min-h-10 flex-col gap-3 overflow-y-auto overscroll-contain px-4 outline-none focus-visible:ring-2 focus-visible:ring-ring/50 [&>*]:shrink-0"
          >
            {problem && (
              <div role="alert">
                <ProblemNote>{problem}</ProblemNote>
              </div>
            )}
            {last?.description && (
              <AlertDialogDescription>
                {last.description}
              </AlertDialogDescription>
            )}
            {last?.details}
          </div>
        )}
        <AlertDialogFooter className="shrink-0 flex-wrap min-[30rem]:flex-row min-[30rem]:justify-end">
          <AlertDialogCancel disabled={pending}>Cancel</AlertDialogCancel>
          <Button
            className="h-auto min-h-8 max-w-full py-1.5 whitespace-normal pointer-coarse:h-auto pointer-coarse:min-h-11"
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
