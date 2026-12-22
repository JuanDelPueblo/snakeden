import { useParams } from "wouter";
import { PageHeader } from "@/web/components/page-header.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { CardSkeleton } from "@/web/components/skeletons.tsx";
import { UsageBar } from "@/web/components/usage-bar.tsx";
import { useDen } from "@/web/live.ts";
import { NotFoundScreen } from "@/web/not-found.tsx";

export default function MachineScreen() {
  const { machine: id } = useParams<{ machine: string }>();
  const machines = useDen("machines");
  const machine = machines?.find((one) => one.id === id);
  if (!machines) return <CardSkeleton />;
  if (!machine) return <NotFoundScreen title="Machine not found" />;

  const { name, online, cpuUse, memory, disk } = machine;
  return (
    <>
      <PageHeader
        title={name}
        description={online ? "Online" : "Offline"}
        back={{ href: "/", label: "Home" }}
      />
      <SectionCard title="In use">
        <div className="grid gap-5 md:grid-cols-3">
          {cpuUse !== undefined && (
            <UsageBar label="Processor" value={cpuUse} />
          )}
          {memory && <UsageBar label="Memory" memory={memory} />}
          {disk && <UsageBar label="Disk" usage={disk} />}
        </div>
      </SectionCard>
    </>
  );
}
