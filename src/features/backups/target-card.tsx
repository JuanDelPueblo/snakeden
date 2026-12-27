import { cn } from "cn";
import {
  ArchiveRestoreIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CloudIcon,
  EllipsisVerticalIcon,
  FlaskConicalIcon,
  HardDriveIcon,
  type LucideIcon,
  ScanSearchIcon,
  ServerIcon,
  SquareIcon,
  Trash2Icon,
  UploadIcon,
  UsbIcon,
  WrenchIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import type { BackupTarget } from "@/core/types.ts";
import { send, useAction } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { Fact, Facts } from "@/web/components/facts.tsx";
import { LevelIcon, ProblemNote } from "@/web/components/notes.tsx";
import { OperationProgress } from "@/web/components/operation-progress.tsx";
import { useResult } from "@/web/components/recent-changes.tsx";
import { RelativeTime, useNow } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu.tsx";
import { formatBytes, formatUpcoming } from "@/web/format.ts";
import { TextLink } from "@/web/components/text-link.tsx";
import { connectionPath } from "@/web/paths.ts";
import { useRunningOperation } from "@/web/live.ts";
import { targetLevel } from "./words.ts";

const icons: Record<BackupTarget["kind"], LucideIcon> = {
  cloud: CloudIcon,
  server: ServerIcon,
  folder: HardDriveIcon,
  disk: UsbIcon,
};

/** What the person stops, by the action that runs. */
const stops: Record<string, string> = {
  "back-up": "backup",
  "check-backups": "check",
  "repair-backups": "repair",
  "test-backups": "test",
};

/** One place that copies go to: how they are, and what can be done with them. */
export function TargetCard({
  target,
  whose,
  machine,
  isOutdated,
  isAlone,
}: {
  target: BackupTarget;
  /** The machine, when there are several. */
  whose?: string;
  machine: string;
  isOutdated: boolean;
  isAlone: boolean;
}) {
  const { id, name, kind, busy, problems, test } = target;
  const operation = useRunningOperation(id);
  const result = useResult(id);
  const run = useAction("/api/backups/run");
  const stop = useAction("/api/backups/stop");
  const Icon = icons[kind];
  const isBusy = operation !== undefined || busy !== undefined || run.pending;
  // Only the machine knows when something can be stopped, and what brings data back never can.
  const whatStops = stops[operation?.action ?? "back-up"] ?? (busy && "backup");
  // A disk that is somewhere else can't be written to.
  const isAway = target.disk?.isThere === false;
  const disabled = isBusy || isOutdated || isAway;
  const isDamaged = problems.some(({ kind }) => kind === "damaged");
  const future = problems.flatMap(({ backups }) => backups ?? []);
  const hasFacts = Boolean(
    target.disk ||
    target.nextAt ||
    target.bytes !== undefined ||
    target.freeBytes !== undefined ||
    test ||
    target.checkedAt,
  );

  return (
    <SectionCard
      id={id}
      variant="panel"
      level={whose ? 3 : 2}
      title={name}
      whose={whose}
      className={cn(
        "flex h-full flex-col [&>div:last-child]:flex [&>div:last-child]:grow [&>div:last-child]:flex-col",
        isAlone && "lg:col-span-2",
      )}
      action={
        <Icon aria-hidden className="size-5 shrink-0 text-muted-foreground" />
      }
    >
      <div className="flex grow flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
          <State
            target={target}
            isShown={operation !== undefined && whatStops !== undefined}
          />
          <div className="flex grow gap-2 *:first:grow @sm:grow-0 @sm:*:first:grow-0">
            {isBusy && whatStops && !isOutdated ? (
              <Button
                variant="outline"
                disabled={stop.pending || !busy}
                focusableWhenDisabled
                aria-label={`Stop ${whatStops} ${whatStops === "backup" ? "to" : "of"} ${name}`}
                onClick={() => stop.run({ id })}
              >
                <SquareIcon />
                Stop {whatStops}
              </Button>
            ) : (
              <Button
                variant={problems.length > 0 && !isAway ? "default" : "outline"}
                disabled={disabled}
                focusableWhenDisabled
                aria-label={`Back up now to ${name}${whose ? ` from ${whose}` : ""}`}
                onClick={() => run.run({ id, action: "back-up" })}
              >
                <UploadIcon />
                Back up now
              </Button>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    disabled={disabled}
                    focusableWhenDisabled
                    variant="outline"
                    size="icon"
                    aria-label={`More for ${name}${whose ? ` of ${whose}` : ""}`}
                  />
                }
              >
                <EllipsisVerticalIcon />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-auto min-w-52">
                <DropdownMenuItem
                  onClick={() => run.run({ id, action: "test-backups" })}
                >
                  <FlaskConicalIcon />
                  Restore a sample
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => run.run({ id, action: "check-backups" })}
                >
                  <ScanSearchIcon />
                  Check all data
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => askForAll(target, machine)}>
                  <ArchiveRestoreIcon />
                  Restore missing apps
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
        {problems.map(({ kind, text }) => (
          <ProblemNote
            key={kind}
            level={kind === "damaged" ? "critical" : "warning"}
            action={
              kind === "damaged" && isDamaged ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={disabled}
                  focusableWhenDisabled
                  onClick={() => askToRepair(target)}
                >
                  <WrenchIcon />
                  Repair backups
                </Button>
              ) : kind === "clock" && future.length > 0 ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={disabled}
                  focusableWhenDisabled
                  onClick={() => askToDelete(target, future.length)}
                >
                  <Trash2Icon />
                  Delete{" "}
                  {future.length === 1
                    ? "1 backup"
                    : `${future.length} backups`}
                </Button>
              ) : undefined
            }
          >
            {text}
          </ProblemNote>
        ))}
        {(operation ?? result) && (
          <div className="border-t border-border/60 pt-4">
            <OperationProgress operation={(operation ?? result)!} />
          </div>
        )}
        <div className="mt-auto flex flex-col gap-3 border-t border-border/60 pt-3">
          {hasFacts && (
            <Facts>
              <Next target={target} />
              {target.bytes !== undefined && (
                <Fact name="Space in use">{formatBytes(target.bytes)}</Fact>
              )}
              {target.freeBytes !== undefined && (
                <Fact name="Free">{formatBytes(target.freeBytes)}</Fact>
              )}
              {test && (
                <Fact name="Sample restored">
                  {test.succeeded ? (
                    <RelativeTime at={test.at} />
                  ) : (
                    "Didn't work"
                  )}
                </Fact>
              )}
              {target.checkedAt && (
                <Fact name="All data checked">
                  <RelativeTime at={target.checkedAt} />
                </Fact>
              )}
            </Facts>
          )}
          <div>
            <TextLink
              href={connectionPath(`backups/${id}`)}
              className="font-medium"
            >
              Check connection
              <span className="sr-only">
                {" "}
                to {name}
                {whose && ` from ${whose}`}
              </span>
            </TextLink>
          </div>
        </div>
      </div>
    </SectionCard>
  );
}

function State({
  target,
  isShown,
}: {
  target: BackupTarget;
  /** The steps of what runs are below already. */
  isShown: boolean;
}) {
  const { busy, goodAt } = target;
  const level = targetLevel(target);
  const look = (icon: ReactNode, text: ReactNode, detail?: ReactNode) => (
    <div className="flex min-w-0 items-start gap-1.5">
      <span className="mt-0.5 shrink-0">{icon}</span>
      <div className="min-w-0">
        <p className="font-medium [overflow-wrap:anywhere]">{text}</p>
        {detail && <p className="text-muted-foreground">{detail}</p>}
      </div>
    </div>
  );
  const last = goodAt && (
    <>
      Last good backup <RelativeTime at={goodAt} />
    </>
  );
  if (busy && !isShown)
    return look(<Spinner className="text-primary" />, busy.step, last);
  if (!goodAt) {
    const icon = level ? (
      <LevelIcon level={level} />
    ) : (
      <CircleDashedIcon aria-hidden className="size-4 text-muted-foreground" />
    );
    return look(icon, "No backup yet");
  }
  return look(
    level ? (
      <LevelIcon level={level} />
    ) : (
      <CircleCheckIcon aria-hidden className="size-4 text-primary" />
    ),
    <>
      Backed up <RelativeTime at={goodAt} />
    </>,
  );
}

function Next({ target: { nextAt, disk } }: { target: BackupTarget }) {
  const now = useNow();
  if (disk) {
    return (
      <Fact name="Disk">
        {!disk.isThere
          ? "Not plugged in"
          : disk.mayBeRemoved
            ? "You can unplug it"
            : "Plugged in, leave it there"}
      </Fact>
    );
  }
  return (
    nextAt && (
      <Fact name="Next backup">{formatNext(Date.parse(nextAt), now)}</Fact>
    )
  );
}

const formatNext = (at: number, now: number) => {
  const text = formatUpcoming(at, now);
  return text.charAt(0).toUpperCase() + text.slice(1);
};

const askToRepair = ({ id, name }: BackupTarget) =>
  confirm({
    title: `Repair the backups in ${name}?`,
    description:
      "Repair removes damaged files from older backups, then backs up the selected data again.",
    action: "Repair backups",
    destructive: true,
    run: () => send("/api/backups/run", { id, action: "repair-backups" }),
  });

const askToDelete = ({ id, name }: BackupTarget, count: number) =>
  confirm({
    title: `Delete ${count === 1 ? "1 backup" : `${count} backups`} with a wrong date in ${name}?`,
    description: "Check first that the date of the machine is right.",
    action: "Delete backups",
    destructive: true,
    run: () => send("/api/backups/delete-future", { id }),
  });

const askForAll = ({ id, name }: BackupTarget, machine: string) =>
  confirm({
    title: `Restore the apps that are missing on ${machine} from ${name}?`,
    action: "Restore apps",
    run: () => send("/api/backups/restore-machine", { id }),
  });
