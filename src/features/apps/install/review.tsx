import { useEffect, useId, useMemo, useRef, useState } from "react";
import { DiffView } from "@/web/components/diff-view.tsx";
import { Fact } from "@/web/components/facts.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { parseDiff } from "@/web/diff.ts";
import type { InstallPlan } from "./shared.ts";

/** What an install would write and make, and the button that does it. */
export function Review({
  title,
  machine,
  plan,
  problem,
  isPending,
  onBack,
  onInstall,
}: {
  /** What gets installed, for example "Jellyfin". */
  title: string;
  machine: string;
  plan: InstallPlan;
  /** Why the last try was refused. */
  problem?: string;
  isPending: boolean;
  onBack: () => void;
  onInstall: () => void;
}) {
  const region = useRef<HTMLDivElement>(null);
  // It takes the place of the form, also when a newer plan takes the place of an older one.
  useEffect(() => {
    scrollTo(0, 0);
    region.current?.focus({ preventScroll: true });
  }, [plan]);

  const notes = [
    ...(plan.usesKept
      ? [
          `This uses the kept data${plan.secrets.length > 0 ? " and passwords" : ""}.`,
        ]
      : []),
    ...plan.notes,
  ];
  return (
    <div
      ref={region}
      role="group"
      aria-label="Review install"
      tabIndex={-1}
      className="flex flex-col gap-4 outline-none"
    >
      {problem && (
        <div role="alert">
          <ProblemNote>{problem}</ProblemNote>
        </div>
      )}
      <SectionCard title="Review">
        <div className="flex flex-col gap-4">
          <dl className="grid gap-x-8 gap-y-3 @md:grid-cols-2">
            <Fact name="Machine">{machine}</Fact>
            {plan.url && <Fact name="Address">{plan.url}</Fact>}
            {plan.dataPath && (
              <Fact name="Folder for its data">{plan.dataPath}</Fact>
            )}
            {plan.secrets.length > 0 && (
              <Fact name="Passwords">
                {plan.secrets.map((name) => (
                  <span key={name} className="block">
                    {name}
                  </span>
                ))}
              </Fact>
            )}
          </dl>
          {notes.map((note) => (
            <ProblemNote key={note} level="info">
              {note}
            </ProblemNote>
          ))}
        </div>
      </SectionCard>
      <SectionCard title="Files in Git" padded={false}>
        <ul className="divide-y divide-border/70">
          {plan.files.map((file) => (
            <PlannedFile key={file.path} {...file} />
          ))}
        </ul>
      </SectionCard>
      <div className="flex flex-wrap justify-end gap-2">
        <Button
          variant="outline"
          disabled={isPending}
          focusableWhenDisabled
          onClick={onBack}
          className="max-sm:grow"
        >
          Back
        </Button>
        <Button
          disabled={isPending}
          focusableWhenDisabled
          onClick={onInstall}
          className="min-w-0 max-sm:grow-[3]"
        >
          {isPending && <Spinner />}
          <span className="truncate">Install {title}</span>
        </Button>
      </div>
    </div>
  );
}

function PlannedFile({
  path,
  text,
  isNew,
  diff,
}: InstallPlan["files"][number]) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const lines = useMemo(() => (diff ? parseDiff(diff) : undefined), [diff]);
  return (
    <li className="flex flex-col gap-3 px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 grow basis-40">
          <div className="font-medium [overflow-wrap:anywhere]">{path}</div>
          <div className="text-muted-foreground">
            {isNew ? "New file" : "Changed file"}
          </div>
        </div>
        <Button
          size="sm"
          variant="outline"
          aria-expanded={open}
          aria-controls={id}
          aria-label={`${open ? "Hide" : "Show"} file ${path}`}
          onClick={() => setOpen(!open)}
        >
          {open ? "Hide file" : "Show file"}
        </Button>
      </div>
      <div id={id} hidden={!open}>
        {open &&
          (!isNew && lines ? (
            <DiffView lines={lines} />
          ) : (
            // Only something that takes the focus can be scrolled with the keyboard.
            <pre
              tabIndex={0}
              role="region"
              aria-label={path}
              className="max-h-[60dvh] overflow-auto rounded-xl border bg-background px-3 py-2 font-mono text-xs/5 outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              {text}
            </pre>
          ))}
      </div>
    </li>
  );
}
