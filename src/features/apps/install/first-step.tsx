import { useState } from "react";
import type { Operation } from "@/core/types.ts";
import { ProblemNote } from "@/web/components/notes.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { useDen } from "@/web/live.ts";
import { recall, remember } from "@/web/storage.ts";

const keyOf = (id: string) => `first-step-done ${id}`;

/**
 * What to do first with an app that was installed a while ago. It goes away with a press here, or with
 * the next change of the app, whichever device that comes from.
 */
export function FirstStep({ appId }: { appId: string }) {
  const last = useDen("operations")?.find(
    ({ target }) => target.kind === "app" && target.id === appId,
  );
  const [done, setDone] = useState<string>();
  if (last?.status !== "succeeded" || !last.firstStep) return null;
  if (done === last.id || recall(keyOf(last.id))) return null;
  return (
    <FirstStepNote
      step={last.firstStep}
      className="mb-4"
      onDone={() => {
        remember(keyOf(last.id), "yes");
        setDone(last.id);
        // The button goes away, and the keyboard would lose its place.
        document.querySelector("h1")?.focus({ preventScroll: true });
      }}
    />
  );
}

export function FirstStepNote({
  step,
  className,
  onDone,
}: {
  step: NonNullable<Operation["firstStep"]>;
  className?: string;
  onDone?: () => void;
}) {
  return (
    <ProblemNote
      level={step.isOpenUntilThen ? "warning" : "info"}
      title="First step"
      className={className}
      action={
        onDone && (
          <Button size="sm" variant="outline" onClick={onDone}>
            Mark as done
          </Button>
        )
      }
    >
      {step.text}
    </ProblemNote>
  );
}
