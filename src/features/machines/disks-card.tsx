import { cn } from "cn";
import { HardDriveIcon } from "lucide-react";
import type { ReactNode } from "react";
import type { Alert, Machine, SystemDisk } from "@/core/types.ts";
import { useAction } from "@/web/api.ts";
import { ExpandableRow } from "@/web/components/expandable-row.tsx";
import { Fact, Facts } from "@/web/components/facts.tsx";
import { List } from "@/web/components/list.tsx";
import { EmptyState, LevelIcon, ProblemNote } from "@/web/components/notes.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ShowMore } from "@/web/components/show-more.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { UsageBar } from "@/web/components/usage-bar.tsx";
import { formatBytes } from "@/web/format.ts";
import { useDen } from "@/web/live.ts";
import { useMachineChange } from "./changes.ts";
import { describeTest, formatHoursOn, testNames } from "./words.ts";

const kinds: Record<SystemDisk["kind"], string | undefined> = {
  hdd: "Hard disk",
  ssd: "SSD",
  unknown: undefined,
};

const conditions: Record<SystemDisk["condition"], string> = {
  healthy: "Healthy",
  failing: "Failing",
  unknown: "Unknown",
};

export function DisksCard({
  machine,
  disks,
  seen,
}: {
  machine: Machine;
  disks: SystemDisk[];
  seen: ReactNode;
}) {
  const alerts = useDen("alerts") ?? [];
  const pools = useDen("pools") ?? [];
  const poolWithout = ({ name }: SystemDisk) =>
    pools.find(
      ({ machineId, disks }) =>
        machineId === machine.id &&
        disks.some((one) => one.name === name && one.condition === "failed"),
    )?.name;
  const isBad = (disk: SystemDisk) =>
    disk.condition === "failing" || poolWithout(disk) !== undefined;
  const { outdated } = useMachineChange(machine);
  /** It says that a disk is too hot. Nobody knows how hot one is in a machine that is silent. */
  const heatOf = (disk: SystemDisk) =>
    isBad(disk) || outdated
      ? undefined
      : alerts.find(
          (one) => one.machineId === machine.id && one.diskId === disk.id,
        );
  const urgency = (disk: SystemDisk) =>
    isBad(disk) ? 2 : heatOf(disk) ? 1 : 0;
  // The ones that need a hand must not hide behind "Show all".
  const sorted = disks.toSorted((a, b) => urgency(b) - urgency(a));
  return (
    <SectionCard title="Disks" description={seen} padded={false}>
      {disks.length === 0 && (
        <EmptyState icon={<HardDriveIcon />} title="No disks found" />
      )}
      <ShowMore items={sorted} limit={8} what="disks">
        {(shown) => (
          <List>
            {shown.map((disk) => (
              <DiskRow
                key={disk.id}
                machine={machine}
                disk={disk}
                heat={heatOf(disk)}
                lostBy={poolWithout(disk)}
              />
            ))}
          </List>
        )}
      </ShowMore>
    </SectionCard>
  );
}

function DiskRow({
  machine,
  disk,
  heat,
  lostBy,
}: {
  machine: Machine;
  disk: SystemDisk;
  heat?: Alert;
  /** The pool that has stopped using it. */
  lostBy?: string;
}) {
  const { name, model, sizeBytes, kind, condition, problem } = disk;
  const { temperatureC, hoursOn, serial, selfTest } = disk;
  const isBad = condition === "failing" || lostBy !== undefined;
  const progress = selfTest?.progress;
  const level = isBad ? "critical" : heat?.level;
  // The number stays with its unit.
  const size = sizeBytes > 0 && formatBytes(sizeBytes).replace(" ", "\u00a0");
  const facts = [model, kinds[kind], size];
  return (
    <ExpandableRow
      icon={
        level ? (
          <LevelIcon level={level} className="size-5" />
        ) : (
          <HardDriveIcon
            aria-hidden
            className="size-5 shrink-0 text-muted-foreground"
          />
        )
      }
      title={name}
      detail={facts.filter(Boolean).join(", ")}
      trailing={
        <span className="flex shrink-0 items-center gap-3 text-muted-foreground">
          {progress !== undefined && <span>Testing</span>}
          {level && (
            <span
              className={cn(
                "font-medium",
                level === "critical" ? "text-destructive" : "text-warning",
              )}
            >
              {lostBy ? "Failed" : isBad ? "Failing" : "Too hot"}
            </span>
          )}
          {temperatureC !== undefined && <span>{temperatureC} °C</span>}
        </span>
      }
    >
      <div className="flex flex-col gap-4 pt-1 pr-4 pb-4 pl-12">
        {isBad && (
          <ProblemNote level="critical">
            {[problem, lostBy && `Pool ${lostBy} has stopped using it.`]
              .filter(Boolean)
              .join(" ")}
          </ProblemNote>
        )}
        {heat && <ProblemNote level={heat.level}>{heat.text}</ProblemNote>}
        <Facts>
          {/* The row says that already. */}
          {!isBad && <Fact name="Condition">{conditions[condition]}</Fact>}
          {hoursOn !== undefined && (
            <Fact name="Running time">{formatHoursOn(hoursOn)}</Fact>
          )}
          {serial && <Fact name="Serial number">{serial}</Fact>}
          {disk.canTest && progress === undefined && (
            <Fact name="Last self-test">
              {selfTest ? (
                <>
                  {describeTest(selfTest)}
                  {selfTest.at && (
                    <span className="font-normal text-muted-foreground">
                      {" "}
                      <RelativeTime at={selfTest.at} />
                    </span>
                  )}
                </>
              ) : (
                "Never"
              )}
            </Fact>
          )}
        </Facts>
        {selfTest && progress !== undefined && (
          <UsageBar label={testNames[selfTest.length]} value={progress} />
        )}
        {disk.canTest && progress === undefined && (
          <TestButtons machine={machine} disk={disk} />
        )}
      </div>
    </ExpandableRow>
  );
}

function TestButtons({
  machine,
  disk: { id, name },
}: {
  machine: Machine;
  disk: SystemDisk;
}) {
  const test = useAction("/api/machines/disks/test");
  const { isClosed, isBusy } = useMachineChange(machine);
  const disabled = isClosed || isBusy || test.pending;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-2">
        {(["short", "long"] as const).map((length) => (
          <Button
            key={length}
            size="sm"
            variant="outline"
            disabled={disabled}
            focusableWhenDisabled
            aria-label={`Start ${length} test of ${name}`}
            onClick={() => test.run({ id: machine.id, disk: id, length })}
          >
            Start {length} test
          </Button>
        ))}
      </div>
      <p className="text-muted-foreground">
        The short one takes a few minutes, the long one several hours.
      </p>
    </div>
  );
}
