import { cn } from "cn";
import { HardDriveIcon } from "lucide-react";
import type { Machine, SystemDisk } from "@/core/types.ts";
import type { StorageDisk } from "@/features/storage/disks.ts";
import { useAction } from "@/web/api.ts";
import { ExpandableRow } from "@/web/components/expandable-row.tsx";
import { Fact, Facts } from "@/web/components/facts.tsx";
import { List, ListRow } from "@/web/components/list.tsx";
import { LevelIcon, ProblemNote } from "@/web/components/notes.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { ShowMore } from "@/web/components/show-more.tsx";
import { TextLink } from "@/web/components/text-link.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import { UsageBar } from "@/web/components/usage-bar.tsx";
import { formatBytes } from "@/web/format.ts";
import { diskAnchor, diskPath, poolPath } from "@/web/paths.ts";
import { useMachineChange } from "./changes.ts";
import { describeTest, formatHoursOn, testNames } from "./words.ts";

const kinds: Record<SystemDisk["kind"], string | undefined> = {
  hdd: "Hard disk",
  ssd: "SSD",
  unknown: undefined,
};

export function DiskList({
  machine,
  disks,
  place,
}: {
  machine: Machine;
  disks: StorageDisk[];
  place: { id: string; visit: number };
}) {
  const meantAt = disks.findIndex(
    ({ disk, primary }) =>
      primary && "id" in disk && diskAnchor(disk.id) === place.id,
  );
  return (
    <ShowMore
      key={meantAt >= 8 ? place.visit : ""}
      items={disks}
      limit={8}
      what="disks"
      startsOpen={meantAt >= 8}
    >
      {(shown) => (
        <List>
          {shown.map((item, index) => (
            <DiskRow
              key={`${"id" in item.disk ? item.disk.id : item.disk.name} ${index === meantAt ? place.visit : ""}`}
              startsOpen={index === meantAt}
              machine={machine}
              item={item}
            />
          ))}
        </List>
      )}
    </ShowMore>
  );
}

function DiskRow({
  machine,
  item: { disk, primary, alerts, level, label, pool, failed },
  startsOpen,
}: {
  machine: Machine;
  item: StorageDisk;
  startsOpen: boolean;
}) {
  const { name, model, sizeBytes, kind, temperatureC } = disk;
  const size = sizeBytes > 0 && formatBytes(sizeBytes).replace(" ", "\u00a0");
  const testing = "id" in disk && disk.selfTest?.progress !== undefined;
  const row = {
    icon: level ? (
      <LevelIcon level={level} className="size-5" />
    ) : (
      <HardDriveIcon
        aria-hidden
        className="size-5 shrink-0 text-muted-foreground"
      />
    ),
    title: name,
    detail: [model, kinds[kind], size].filter(Boolean).join(", "),
    trailing: (
      <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-muted-foreground">
        {testing && <span>Testing</span>}
        <span
          className={cn(
            level && "font-medium",
            level === "critical" && "text-destructive",
            level === "warning" && "text-warning",
          )}
        >
          {label}
        </span>
        {temperatureC !== undefined && <span>{temperatureC} °C</span>}
      </span>
    ),
  };
  // A pool can still name a missing disk. A second mount links to the same self-test controls.
  if (!("id" in disk)) return <ListRow {...row} />;
  if (!primary)
    return <ListRow {...row} href={diskPath(machine.id, disk.id)} />;
  const { hoursOn, serial, selfTest } = disk;
  const progress = selfTest?.progress;
  const about = [
    disk.problem,
    failed && pool && `Pool ${pool.name} has stopped using it.`,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <ExpandableRow
      {...row}
      anchor={diskAnchor(disk.id)}
      startsOpen={startsOpen}
    >
      <div className="flex flex-col gap-4 pt-1 pb-4 pl-8 in-data-[surface=panel]:pr-4 in-data-[surface=panel]:pl-12">
        {about && <ProblemNote level="critical">{about}</ProblemNote>}
        {alerts.map(({ id, level, title, text }) => (
          <ProblemNote key={id} level={level} title={title}>
            {text}
          </ProblemNote>
        ))}
        <Facts>
          <Fact name="Device path">/dev/{name}</Fact>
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
