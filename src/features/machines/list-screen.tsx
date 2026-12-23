import { ChevronRightIcon, PlusIcon, ServerIcon } from "lucide-react";
import { useId } from "react";
import { Link } from "wouter";
import type { Machine } from "@/core/types.ts";
import {
  MachineUsage,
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
      <MachineUsageLegend machines={machines ?? []} className="mb-3" />
      <ul className="grid gap-4 lg:grid-cols-2">
        {machines?.map((machine) => (
          <li key={machine.id} className="min-w-0">
            <MachineCard machine={machine} />
          </li>
        ))}
      </ul>
    </>
  );
}

function MachineCard({ machine }: { machine: Machine }) {
  const { id, name } = machine;
  const heading = useId();
  const problems = useProblems().filter(
    (one) =>
      one.machineId === id &&
      // The line below the name says that already.
      one.id !== offlineProblem(id),
  );
  const isHere = (one: { machineId: string }) => one.machineId === id;
  const apps = useDen("apps")?.filter(isHere).length ?? 0;
  const vms = useDen("vms")?.filter(isHere).length ?? 0;
  const counts = [
    apps > 0 && `${apps} ${apps === 1 ? "app" : "apps"}`,
    vms > 0 && `${vms} ${vms === 1 ? "VM" : "VMs"}`,
  ].filter(Boolean);
  return (
    <Card className="h-full">
      <section
        aria-labelledby={heading}
        className="relative flex h-full flex-col gap-4 p-4 transition-colors hover:bg-muted/60"
      >
        <div className="flex items-start gap-3">
          <div className="min-w-0 grow">
            <h2
              id={heading}
              className="text-base font-semibold [overflow-wrap:anywhere]"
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
