import { FileIcon } from "lucide-react";
import { type ReactNode, useEffect, useRef } from "react";
import { accessLabels } from "@/config/access.ts";
import { ExpandableRow } from "@/web/components/expandable-row.tsx";
import { Fact } from "@/web/components/facts.tsx";
import { List } from "@/web/components/list.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import type { InstallPlan } from "./shared.ts";

/** What will be there after an install, in words, and the button that does it. */
export function Review({
  machine,
  plan,
  problem,
  isPending,
  onBack,
  onInstall,
}: {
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
  const { name, url, access, folders, ports, secrets, updatesItself } = plan;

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
      <SectionCard title="What will be there">
        <div className="flex flex-col gap-4">
          <dl className="grid gap-x-8 gap-y-3 @md:grid-cols-2">
            <Fact name="Machine">{machine}</Fact>
            <Fact name="Address">{url ?? "None"}</Fact>
            {access && (
              <Fact name="Who can open it">{accessLabels[access]}</Fact>
            )}
            {folders.length > 0 && (
              <Fact
                name={folders.length === 1 ? "Your folder" : "Your folders"}
              >
                <Lines all={folders} />
              </Fact>
            )}
            <Fact name="Its data">
              On {machine}, with a copy before each update
            </Fact>
            {secrets.length > 0 && (
              <Fact name="Passwords">
                {secrets.length}, and only {machine} can read{" "}
                {secrets.length === 1 ? "it" : "them"}
              </Fact>
            )}
            {ports.length > 0 && (
              <Fact name="Ports that the machine opens">
                {ports.join(", ")}
              </Fact>
            )}
            <Fact name="New versions">
              {updatesItself ? "Installed by themselves" : "Wait for you"}
            </Fact>
          </dl>
          {plan.warnings.map((warning) => (
            <ProblemNote key={warning}>{warning}</ProblemNote>
          ))}
        </div>
      </SectionCard>
      {plan.changes.length > 0 && (
        <SectionCard
          title="Changes to your file"
          description="An app here needs some things in another way."
          padded={false}
        >
          <ul className="divide-y divide-border/70">
            {plan.changes.map(({ what, why }) => (
              <li key={what} className="px-4 py-3 [overflow-wrap:anywhere]">
                <p className="font-medium">{what}</p>
                <p className="text-muted-foreground">{why}</p>
              </li>
            ))}
          </ul>
        </SectionCard>
      )}
      <SectionCard
        title="Files in Git"
        description="You can change them in the settings of the app later."
        padded={false}
      >
        <List>
          {plan.files.map(({ path, text }) => (
            <ExpandableRow
              key={path}
              icon={
                <FileIcon
                  aria-hidden
                  className="size-4 text-muted-foreground"
                />
              }
              title={path.split("/").slice(2).join("/")}
            >
              {/* Only something that takes the focus can be scrolled with the keyboard. */}
              <pre
                tabIndex={0}
                role="region"
                aria-label={path}
                className="mx-4 mb-4 max-h-[60dvh] overflow-auto rounded-xl border bg-background px-3 py-2 font-mono text-xs/5 outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                {text}
              </pre>
            </ExpandableRow>
          ))}
        </List>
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
          <span className="truncate">Install {name}</span>
        </Button>
      </div>
    </div>
  );
}

const Lines = ({ all }: { all: string[] }): ReactNode =>
  all.map((one) => (
    <span key={one} className="block">
      {one}
    </span>
  ));
