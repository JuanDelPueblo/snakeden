import { ChevronRightIcon, PlusIcon, ServerIcon } from "lucide-react";
import { useId } from "react";
import { Link } from "wouter";
import type { Machine } from "@/core/types.ts";
import {
  MachineRings,
  MachineUsageLegend,
} from "@/web/components/machine-usage.tsx";
import { EmptyState, LevelIcon } from "@/web/components/notes.tsx";
import { PageHeader } from "@/web/components/page-header.tsx";
import { Card } from "@/web/components/section-card.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { buttonVariants } from "@/web/components/ui/button.tsx";
import { useIsHome } from "@/web/dens.ts";
import { useDen } from "@/web/live.ts";
import { addMachinePath, machinePath } from "@/web/paths.ts";
import { countProblems, useProblems } from "@/web/problems.ts";
import { Farewells } from "./farewells.tsx";
import { MachineSummary, offlineProblem } from "./summary.tsx";

export default function MachinesScreen() {
  const machines = useDen("machines");
  const isHome = useIsHome();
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
        <Card>
          <MachineUsageLegend
            machines={machines}
            className="border-b border-border/50 px-0 pb-3"
          />
          <ul className="divide-y divide-border/70">
            {machines.map((machine) => (
              <li key={machine.id} className="min-w-0">
                <MachineRow machine={machine} />
              </li>
            ))}
          </ul>
        </Card>
      )}
    </>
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
      className="relative isolate grid gap-3 px-0 py-4 before:pointer-events-none before:absolute before:-inset-x-2 before:inset-y-0 before:-z-10 before:rounded-lg before:transition-colors hover:before:bg-hover active:before:bg-active @2xl:grid-cols-[minmax(0,1fr)_minmax(21rem,55%)_1rem] @2xl:items-center @2xl:gap-x-6"
    >
      <div className="flex min-w-0 items-start gap-3">
        <div className="min-w-0 grow">
          <h2
            id={heading}
            className="text-lg font-semibold tracking-tight [overflow-wrap:anywhere]"
          >
            <Link
              href={machinePath(id)}
              className="outline-none after:absolute after:-inset-x-2 after:inset-y-0 focus-visible:after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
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
          className="mt-1 size-4 shrink-0 text-muted-foreground @2xl:hidden"
        />
      </div>
      <MachineRings machine={machine} />
      <ChevronRightIcon
        aria-hidden
        className="col-start-3 row-start-1 hidden size-4 text-muted-foreground @2xl:block"
      />
    </section>
  );
}
