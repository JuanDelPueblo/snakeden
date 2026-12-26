import { cn } from "cn";
import {
  ChevronRightIcon,
  LayoutGridIcon,
  ListIcon,
  PlusIcon,
  ServerIcon,
} from "lucide-react";
import { useId, useState } from "react";
import { Link } from "wouter";
import type { Machine } from "@/core/types.ts";
import { useBusy } from "@/web/busy.ts";
import {
  MachineUsage,
  MachineUsageLegend,
} from "@/web/components/machine-usage.tsx";
import { EmptyState, LevelIcon } from "@/web/components/notes.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { Card } from "@/web/components/section-card.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { Button, buttonVariants } from "@/web/components/ui/button.tsx";
import { UsageHead } from "@/web/components/usage-bar.tsx";
import { useIsHome } from "@/web/dens.ts";
import { share } from "@/web/format.ts";
import { useDen } from "@/web/live.ts";
import { addMachinePath, machinePath } from "@/web/paths.ts";
import { countProblems, useProblems } from "@/web/problems.ts";
import { recall, remember } from "@/web/storage.ts";
import { storageOf } from "@/web/usage-parts.ts";
import { Farewells } from "./farewells.tsx";
import { MachineSummary, offlineProblem } from "./summary.tsx";

type View = "list" | "cards";

const viewKey = "machines-view";

const readView = (): View => (recall(viewKey) === "cards" ? "cards" : "list");

export default function MachinesScreen() {
  const machines = useDen("machines");
  const isHome = useIsHome();
  const [view, setView] = useState<View>(readView);
  const chooseView = (next: View) => {
    setView(next);
    remember(viewKey, next);
  };
  return (
    <>
      <PageHeader
        title="Machines"
        actions={
          !isHome && (
            <Link href={addMachinePath} className={buttonVariants()}>
              <PlusIcon />
              Add machine
            </Link>
          )
        }
      />
      <Farewells />
      {!machines && <CardSkeleton />}
      {machines?.length === 0 && (
        <Card>
          <EmptyState icon={<ServerIcon />} title="No machines" />
        </Card>
      )}
      {machines && machines.length > 0 && (
        <div className="mb-3 flex flex-wrap items-center gap-x-4 gap-y-2">
          {view === "cards" && (
            <MachineUsageLegend machines={machines} className="min-w-0" />
          )}
          <ViewSwitch view={view} onChange={chooseView} />
        </div>
      )}
      {machines &&
        machines.length > 0 &&
        (view === "cards" ? (
          <ul className="grid gap-4 lg:grid-cols-2">
            {machines.map((machine) => (
              <li key={machine.id} className="min-w-0">
                <MachineCard machine={machine} />
              </li>
            ))}
          </ul>
        ) : (
          <Card>
            <ul className="divide-y divide-border/70">
              {machines.map((machine) => (
                <li key={machine.id} className="min-w-0">
                  <MachineRow machine={machine} />
                </li>
              ))}
            </ul>
          </Card>
        ))}
    </>
  );
}

const views = [
  { value: "list", label: "List", icon: ListIcon },
  { value: "cards", label: "Cards", icon: LayoutGridIcon },
] as const;

function ViewSwitch({
  view,
  onChange,
}: {
  view: View;
  onChange: (view: View) => void;
}) {
  return (
    <div
      role="group"
      aria-label="View"
      className="ml-auto inline-flex shrink-0 items-center gap-0.5 rounded-xl border border-border bg-muted p-1"
    >
      {views.map(({ value, label, icon: Icon }) => {
        const active = view === value;
        return (
          <Button
            key={value}
            type="button"
            variant="ghost"
            aria-pressed={active}
            onClick={() => onChange(value)}
            className={cn(
              "h-8 gap-1.5 rounded-lg px-2.5 pointer-coarse:h-11",
              active
                ? "bg-card text-foreground shadow-sm hover:bg-card dark:bg-card"
                : "text-muted-foreground hover:bg-card/60 hover:text-foreground",
            )}
          >
            <Icon aria-hidden />
            {label}
          </Button>
        );
      })}
    </div>
  );
}

function useProblemsOf(machine: Machine) {
  return useProblems().filter(
    (one) =>
      one.machineId === machine.id &&
      // The line below the name says that already.
      one.id !== offlineProblem(machine.id),
  );
}

function useCountsOf(machine: Machine) {
  const isHere = (one: { machineId: string }) => one.machineId === machine.id;
  const apps = useDen("apps")?.filter(isHere).length ?? 0;
  const vms = useDen("vms")?.filter(isHere).length ?? 0;
  return [
    apps > 0 && `${apps} ${apps === 1 ? "app" : "apps"}`,
    vms > 0 && `${vms} ${vms === 1 ? "VM" : "VMs"}`,
  ].filter(Boolean);
}

function MachineRow({ machine }: { machine: Machine }) {
  const { id, name } = machine;
  const heading = useId();
  const problems = useProblemsOf(machine);
  const counts = useCountsOf(machine);
  return (
    <section
      aria-labelledby={heading}
      className="relative grid gap-3 px-1 py-4 transition-colors hover:bg-muted/60 md:grid-cols-[minmax(0,1fr)_minmax(0,22rem)_1rem] md:items-start md:gap-x-6 xl:grid-cols-[minmax(0,1fr)_minmax(0,30rem)_1rem]"
    >
      <div className="flex min-w-0 items-start gap-3">
        <div className="min-w-0 grow">
          <h2
            id={heading}
            className="text-lg font-semibold tracking-tight [overflow-wrap:anywhere]"
          >
            <Link
              href={machinePath(id)}
              className="outline-none after:absolute after:inset-0 after:rounded-2xl focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
            >
              {name}
            </Link>
          </h2>
          <div className="mt-0.5 text-muted-foreground">
            <MachineSummary machine={machine} />
          </div>
          {problems[0] && (
            <p className="mt-2 flex items-center gap-2 font-medium">
              <LevelIcon level={problems[0].level} />
              {countProblems(problems.length)}
            </p>
          )}
          {counts.length > 0 && (
            <p className="mt-1 text-muted-foreground">{counts.join(", ")}</p>
          )}
        </div>
        <ChevronRightIcon
          aria-hidden
          className="mt-1 size-4 shrink-0 text-muted-foreground md:hidden"
        />
      </div>
      <MachineNumbers machine={machine} className="text-[0.8125rem]" />
      <ChevronRightIcon
        aria-hidden
        className="col-start-3 row-start-1 mt-1 hidden size-4 text-muted-foreground md:block"
      />
    </section>
  );
}

function MachineNumbers({
  machine,
  className,
}: {
  machine: Machine;
  className?: string;
}) {
  const busy = useBusy(machine);
  const storage = storageOf(machine, useDen("pools") ?? [], true);
  if (storage.length === 0 && !busy) return null;
  return (
    <div
      className={cn(
        "grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(11rem,100%),1fr))] gap-x-5 gap-y-1.5",
        className,
      )}
    >
      {busy && (
        <>
          <UsageHead
            label="Processor"
            isPending={busy.isPending}
            value={busy.cores / busy.threads}
          />
          <UsageHead
            label="Memory"
            isPending={busy.isPending}
            memory={busy.memory}
          />
        </>
      )}
      {storage.map((one) =>
        one.parts ? (
          <UsageHead
            key={one.name}
            label={one.name}
            usage={one.usage}
            level={one.level}
          />
        ) : (
          <UsageHead
            key={one.name}
            label={`${one.name} (read-only)`}
            value={share(one.usage)}
          />
        ),
      )}
    </div>
  );
}

function MachineCard({ machine }: { machine: Machine }) {
  const { id, name } = machine;
  const heading = useId();
  const problems = useProblemsOf(machine);
  const counts = useCountsOf(machine);
  return (
    <Card variant="panel" className="h-full">
      <section
        aria-labelledby={heading}
        className="relative flex h-full flex-col gap-4 p-4 transition-colors hover:bg-muted/60"
      >
        <div className="flex items-start gap-3">
          <div className="min-w-0 grow">
            <h2
              id={heading}
              className="text-lg font-semibold tracking-tight [overflow-wrap:anywhere]"
            >
              <Link
                href={machinePath(id)}
                className="outline-none after:absolute after:inset-0 after:rounded-2xl focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
              >
                {name}
              </Link>
            </h2>
            <div className="text-muted-foreground">
              <MachineSummary machine={machine} />
            </div>
          </div>
          <ChevronRightIcon
            aria-hidden
            className="mt-1 size-4 shrink-0 text-muted-foreground"
          />
        </div>
        {problems[0] && (
          <p className="flex items-center gap-2 font-medium">
            <LevelIcon level={problems[0].level} />
            {countProblems(problems.length)}
          </p>
        )}
        <MachineUsage machine={machine} />
        {counts.length > 0 && (
          <p className="mt-auto text-muted-foreground">{counts.join(", ")}</p>
        )}
      </section>
    </Card>
  );
}
