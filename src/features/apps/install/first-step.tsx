import { useState } from "react";
import { Problem } from "@/core/drivers.ts";
import type { App } from "@/core/types.ts";
import { send } from "@/web/api.ts";
import { ProblemNote } from "@/web/components/notes.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { toast } from "@/web/components/ui/toast.tsx";

/** What to do first with a new app. It stays on every device until someone has done it. */
export function FirstStep({
  app: { id, firstStep, firstStepIsImportant },
}: {
  app: App;
}) {
  const [pending, setPending] = useState(false);
  if (!firstStep) return null;

  async function finish() {
    setPending(true);
    try {
      await send("/api/install/first-step-done", { id });
      // The button goes away, and the keyboard would lose its place.
      document.querySelector("h1")?.focus({ preventScroll: true });
    } catch (error) {
      setPending(false);
      if (!(error instanceof Problem)) throw error;
      if (error.status !== 401) {
        toast.add({ type: "error", title: error.message });
      }
    }
  }

  return (
    <ProblemNote
      level={firstStepIsImportant ? "warning" : "info"}
      // On one line with the button, the text is in its middle.
      className="mb-4 @3xl:items-center @3xl:[&>svg]:mt-0"
      action={
        <Button
          size="sm"
          variant="outline"
          disabled={pending}
          focusableWhenDisabled
          onClick={finish}
        >
          {pending && <Spinner />}
          Done
        </Button>
      }
    >
      {firstStep}
    </ProblemNote>
  );
}
