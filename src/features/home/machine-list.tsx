import { ChevronRightIcon, CloudOffIcon, ServerIcon } from "lucide-react";
import { useId } from "react";
import { Link } from "wouter";
import type { Machine } from "@/core/types.ts";
import { MachineUsageLegend } from "@/web/components/machine-usage.tsx";
import { EmptyState } from "@/web/components/notes.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ListSkeleton } from "@/web/components/skeletons.tsx";
import { useDen } from "@/web/live.ts";
import { machinePath } from "@/web/paths.ts";
import { MachineRings } from "./machine-rings.tsx";

export function MachineList() {
  const machines = useDen("machines");
  return (
    <SectionCard title="Machines" padded={false}>
      <MachineUsageLegend
        machines={(machines ?? []).filter(({ online }) => online !== false)}
        className="gap-x-3 px-1 pt-3 pb-2"
      />
      {!machines && <ListSkeleton rows={2} />}
      {machines?.length === 0 && (
        <EmptyState icon={<ServerIcon />} title="No machines" />
      )}
      {machines && machines.length > 0 && (
        <ul className="divide-y divide-border/70">
          {machines.map((machine) => (
            <li key={machine.id}>
              <MachineSection machine={machine} />
            </li>
          ))}
        </ul>
      )}
    </SectionCard>
  );
}

function MachineSection({ machine }: { machine: Machine }) {
  const heading = useId();
  return (
    <section
      aria-labelledby={heading}
      className="relative px-1 py-4 transition-colors hover:bg-muted/60 active:bg-muted"
    >
      <div className="flex flex-wrap items-start gap-x-3 gap-y-1">
        <h3
          id={heading}
          className="min-w-0 grow basis-36 text-base font-semibold [overflow-wrap:anywhere]"
        >
          <Link
            href={machinePath(machine.id)}
            className="outline-none after:absolute after:inset-0 after:z-10 focus-visible:after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
          >
            {machine.name}
          </Link>
        </h3>
        <div className="flex shrink-0 items-center gap-1.5">
          <MachineState machine={machine} />
          <ChevronRightIcon
            aria-hidden
            className="size-4 shrink-0 text-muted-foreground"
          />
        </div>
      </div>
      {machine.online !== false && (
        <MachineRings machine={machine} className="mt-3" />
      )}
    </section>
  );
}

function MachineState({ machine: { online } }: { machine: Machine }) {
  if (online === false) {
    return (
      <span className="inline-flex items-center gap-1.5 text-destructive">
        <CloudOffIcon aria-hidden className="size-4" />
        Offline
      </span>
    );
  }
  return online === null ? (
    <span className="text-muted-foreground">Not known yet</span>
  ) : (
    <span className="sr-only">Online</span>
  );
}
