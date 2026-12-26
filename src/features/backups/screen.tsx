import { cn } from "cn";
import { ArchiveIcon, PlusIcon } from "lucide-react";
import { Link } from "wouter";
import type { Machine, MachineBackups } from "@/core/types.ts";
import { List, ListRow } from "@/web/components/list.tsx";
import { EmptyState, ProblemNote } from "@/web/components/notes.tsx";
import { NothingFrom, OutdatedNote } from "@/web/components/outdated-note.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { Card } from "@/web/components/section-card.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { buttonVariants } from "@/web/components/ui/button.tsx";
import { useIsHome } from "@/web/dens.ts";
import { useDen } from "@/web/live.ts";
import { usePlace, useReturnToLink } from "@/web/navigation.ts";
import { addBackupPath, backupSelectionPath } from "@/web/paths.ts";
import { useOutdated } from "@/web/problems.ts";
import { ItemsCard } from "./items-card.tsx";
import { TargetCard } from "./target-card.tsx";
import { targetLevel } from "./words.ts";

export default function BackupsScreen() {
  const backups = useDen("backups");
  const machines = useDen("machines") ?? [];
  const known = backups !== undefined;
  const parts = machines.flatMap((machine) => {
    const own = backups?.find(({ machineId }) => machineId === machine.id);
    return own ? [{ machine, own }] : [];
  });
  // A VM can copy its disk to another pool without a file backup destination.
  const selected = ({ own }: { own: MachineBackups }) =>
    own.targets.length > 0 || own.items.some((item) => item.kind === "vm");
  const started = parts.filter(selected);
  const rest = parts.filter((one) => !selected(one));

  // The browser looks for the place in the address before it is on the page.
  usePlace(known);
  useReturnToLink(known, "/storage/backups");

  return (
    <>
      <PageHeader
        title="Backups"
        back={{ href: "/storage", label: "Storage" }}
        actions={
          started.length === 1 && rest.length === 0 ? (
            <BackupActions machine={started[0]!.machine} />
          ) : undefined
        }
      />
      {!backups && <CardSkeleton />}
      <div className="flex flex-col gap-8">
        {backups && started.length === 0 && (
          <NothingFrom capability="storage">
            <NothingYet machines={rest.map(({ machine }) => machine)} />
          </NothingFrom>
        )}
        {started.map(({ machine, own }) => (
          <OneMachine
            key={machine.id}
            machine={machine}
            backups={own}
            isOnly={parts.length === 1}
          />
        ))}
        {started.length > 0 && rest.length > 0 && (
          <Card>
            <List label="Machines without backups">
              {rest.map(({ machine }) => (
                <ListRow
                  key={machine.id}
                  icon={
                    <ArchiveIcon
                      aria-hidden
                      className="size-5 shrink-0 text-muted-foreground"
                    />
                  }
                  title={machine.name}
                  detail="Nothing is backed up yet"
                  actions={
                    <div className="flex flex-wrap justify-end gap-2">
                      <SelectLink machine={machine} />
                      <AddLink machine={machine} isFirst />
                    </div>
                  }
                />
              ))}
            </List>
          </Card>
        )}
      </div>
    </>
  );
}

function SelectLink({ machine }: { machine: Machine }) {
  if (useIsHome() || !machine.canChange) return null;
  return (
    <Link
      href={backupSelectionPath(machine.id)}
      className={buttonVariants({ variant: "outline" })}
    >
      Choose folders and VMs<span className="sr-only"> on {machine.name}</span>
    </Link>
  );
}

function BackupActions({ machine }: { machine: Machine }) {
  return (
    <>
      <SelectLink machine={machine} />
      <AddLink machine={machine} />
    </>
  );
}

function AddLink({
  machine: { id, name },
  isFirst = false,
}: {
  machine: Machine;
  isFirst?: boolean;
}) {
  if (useIsHome()) return null;
  return (
    <Link
      href={addBackupPath(id)}
      className={cn(
        buttonVariants({
          variant: "outline",
          size: isFirst ? "sm" : "default",
        }),
      )}
      aria-label={
        isFirst ? `Set up backups of ${name}` : `Add place for ${name}`
      }
    >
      <PlusIcon />
      {isFirst ? "Set up" : "Add place"}
    </Link>
  );
}

function NothingYet({ machines }: { machines: Machine[] }) {
  const [only, second] = machines;
  const isHome = useIsHome();
  return (
    <Card>
      <EmptyState
        icon={<ArchiveIcon />}
        title="Nothing is backed up yet"
        action={
          only && !second && !isHome ? (
            <div className="flex flex-wrap justify-center gap-2">
              <Link href={addBackupPath(only.id)} className={buttonVariants()}>
                Set up backups
              </Link>
              <SelectLink machine={only} />
            </div>
          ) : undefined
        }
      >
        Copies in another place bring back your apps and files when a disk or a
        whole machine is gone.
      </EmptyState>
      {second && (
        <div className="border-t">
          <List label="Machines">
            {machines.map((machine) => (
              <ListRow
                key={machine.id}
                title={machine.name}
                actions={
                  <div className="flex flex-wrap justify-end gap-2">
                    <SelectLink machine={machine} />
                    <AddLink machine={machine} isFirst />
                  </div>
                }
              />
            ))}
          </List>
        </div>
      )}
    </Card>
  );
}

function OneMachine({
  machine,
  backups,
  isOnly,
}: {
  machine: Machine;
  backups: MachineBackups;
  isOnly: boolean;
}) {
  const outdated = useOutdated(machine.id);
  const { targets, items, problem } = backups;
  // Those that need a look come first.
  const sorted = targets.toSorted(
    (a, b) => Number(!targetLevel(a)) - Number(!targetLevel(b)),
  );
  return (
    <section aria-label={machine.name} className="flex flex-col gap-4">
      {!isOnly && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="min-w-0 text-lg font-semibold [overflow-wrap:anywhere]">
            {machine.name}
          </h2>
          <div className="flex flex-wrap gap-2">
            <BackupActions machine={machine} />
          </div>
        </div>
      )}
      {outdated && <OutdatedNote machine={machine.name} outdated={outdated} />}
      {problem && <ProblemNote>{problem}</ProblemNote>}
      <div className="grid items-start gap-4 lg:grid-cols-2">
        {sorted.map((target) => (
          <TargetCard
            key={target.id}
            target={target}
            whose={isOnly ? undefined : machine.name}
            machine={machine.name}
            isOutdated={outdated !== undefined}
            isAlone={targets.length === 1}
          />
        ))}
      </div>
      <ItemsCard
        machineId={machine.id}
        whose={isOnly ? undefined : machine.name}
        items={items}
      />
    </section>
  );
}
