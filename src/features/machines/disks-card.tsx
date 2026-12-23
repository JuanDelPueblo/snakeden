import { cn } from "cn";
import { HardDriveIcon } from "lucide-react";
import type { ReactNode } from "react";
import type { Alert, Machine, Pool, SystemDisk } from "@/core/types.ts";
import { useAction } from "@/web/api.ts";
import { ExpandableRow } from "@/web/components/expandable-row.tsx";
import { Fact, Facts } from "@/web/components/facts.tsx";
import { List } from "@/web/components/list.tsx";
import { EmptyState, LevelIcon, ProblemNote } from "@/web/components/notes.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ShowMore } from "@/web/components/show-more.tsx";
import { TextLink } from "@/web/components/text-link.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { UsageBar } from "@/web/components/usage-bar.tsx";
import { formatBytes } from "@/web/format.ts";
import { useDen } from "@/web/live.ts";
import { diskAnchor, poolPath } from "@/web/paths.ts";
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
  place,
}: {
  machine: Machine;
  disks: SystemDisk[];
  seen: ReactNode;
  /** The place on the page that the address names. A disk there is open. */
  place: { id: string; visit: number };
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
  /** What else is wrong with a disk. Nobody knows how hot one is in a machine that is silent. */
  const alertsAbout = (disk: SystemDisk) =>
    isBad(disk) || outdated
      ? []
      : alerts.filter(
          (one) => one.machineId === machine.id && one.diskId === disk.id,
        );
  const urgency = (disk: SystemDisk) =>
    isBad(disk) ? 2 : alertsAbout(disk).length > 0 ? 1 : 0;
  // The ones that need a hand must not hide behind "Show all".
  const sorted = disks.toSorted((a, b) => urgency(b) - urgency(a));
  const meantAt = sorted.findIndex((disk) => diskAnchor(disk.id) === place.id);
  return (
    <SectionCard title="Disks" description={seen} padded={false}>
      {disks.length === 0 && (
        <EmptyState icon={<HardDriveIcon />} title="No disks found" />
      )}
      <ShowMore
        key={meantAt >= 8 ? place.visit : ""}
        items={sorted}
        limit={8}
        what="disks"
        startsOpen={meantAt >= 8}
      >
        {(shown) => (
          <List>
            {shown.map((disk) => {
              const anchor = diskAnchor(disk.id);
              const isMeant = place.id === anchor;
              return (
                <DiskRow
                  // Whoever follows a link to it again finds it open again.
                  key={`${disk.id} ${isMeant ? place.visit : ""}`}
                  anchor={anchor}
                  startsOpen={isMeant}
                  machine={machine}
                  disk={disk}
                  alerts={alertsAbout(disk)}
                  lostBy={poolWithout(disk)}
                  pool={pools.find(
                    (one) =>
                      one.machineId === machine.id &&
                      one.disks.some(({ name }) => name === disk.name),
                  )}
                />
              );
            })}
          </List>
        )}
      </ShowMore>
    </SectionCard>
  );
}

function DiskRow({
  machine,
  disk,
  alerts,
  pool,
  lostBy,
  ...place
}: {
  anchor: string;
  startsOpen: boolean;
  machine: Machine;
  disk: SystemDisk;
  alerts: Alert[];
  pool?: Pool;
  /** The pool that has stopped using it. */
  lostBy?: string;
}) {
  const { name, model, sizeBytes, kind, condition, problem } = disk;
  const { temperatureC, hoursOn, serial, selfTest } = disk;
  const isBad = condition === "failing" || lostBy !== undefined;
  const progress = selfTest?.progress;
  const isCritical = isBad || alerts.some(({ level }) => level === "critical");
  const level = isCritical ? "critical" : alerts[0]?.level;
  // The word and the temperature in the row say enough about it.
  const others = alerts.filter(({ id }) => !id.includes("/hot/"));
  const about = [problem, lostBy && `Pool ${lostBy} has stopped using it.`];
  const word = lostBy
    ? "Failed"
    : isBad
      ? "Failing"
      : others.length > 0
        ? "Needs attention"
        : "Too hot";
  // The number stays with its unit.
  const size = sizeBytes > 0 && formatBytes(sizeBytes).replace(" ", "\u00a0");
  const facts = [model, kinds[kind], size];
  return (
    <ExpandableRow
      {...place}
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
              {word}
            </span>
          )}
          {temperatureC !== undefined && <span>{temperatureC} °C</span>}
        </span>
      }
    >
      <div className="flex flex-col gap-4 pt-1 pr-4 pb-4 pl-12">
        {isBad && (
          <ProblemNote level="critical">
            {about.filter(Boolean).join(" ")}
          </ProblemNote>
        )}
        {others.map(({ id, level, title, text }) => (
          <ProblemNote key={id} level={level} title={title}>
            {text}
          </ProblemNote>
        ))}
        <Facts>
          {/* The row says that already. */}
          {!isBad && <Fact name="Condition">{conditions[condition]}</Fact>}
          {pool && (
            <Fact name="Pool">
              <TextLink href={poolPath(pool.id)}>{pool.name}</TextLink>
            </Fact>
          )}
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
