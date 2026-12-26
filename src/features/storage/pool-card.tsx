import { cn } from "cn";
import {
  ChevronRightIcon,
  CircleCheckIcon,
  FolderIcon,
  type LucideIcon,
  MonitorIcon,
  ScanSearchIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "lucide-react";
import { type ReactNode, useId } from "react";
import { Link } from "wouter";
import { completeContents, type Content, describeSafety } from "./words.ts";
import { poolProblem } from "@/core/pool-problem.ts";
import type { Disk, Machine, Pool } from "@/core/types.ts";
import { AppIcon } from "@/web/components/app-icon.tsx";
import { LevelIcon, ProblemNote } from "@/web/components/notes.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { ShowMore } from "@/web/components/show-more.tsx";
import { UsageBar } from "@/web/components/usage-bar.tsx";
import { poolParts } from "@/web/usage-parts.ts";
import { formatBytes } from "@/web/format.ts";
import { useDen } from "@/web/live.ts";
import { appPath, changeSharePath, diskPath, vmPath } from "@/web/paths.ts";
import { poolLevel } from "@/web/problems.ts";

export function PoolCard({
  pool,
  machine,
  children,
}: {
  pool: Pool;
  machine: Machine | undefined;
  children?: ReactNode;
}) {
  const { id, name, problem, advice, usage, checkedAt } = pool;
  const safety = describeSafety(pool);
  const isSafe = pool.toleratesFailures > 0;
  // A pool that could not be opened since the den started has no size.
  const isSizeKnown = usage.totalBytes > 0;
  const heading = useId();
  return (
    <section id={id} className="@container min-w-0" aria-labelledby={heading}>
      <div className="flex flex-wrap items-center justify-between gap-3 pb-3">
        <h3
          id={heading}
          className="min-w-0 text-lg font-semibold tracking-tight [overflow-wrap:anywhere]"
        >
          {name}
        </h3>
        <PoolCondition pool={pool} />
      </div>
      <div className="flex flex-col gap-4">
        {problem && (
          <ProblemNote
            level={poolLevel(pool)}
            title={poolProblem(pool, machine?.name ?? pool.machineId)}
          >
            {advice}
          </ProblemNote>
        )}
        {isSizeKnown && (
          <UsageBar
            label="Space in use"
            usage={usage}
            parts={poolParts(pool)}
            withAmounts
          />
        )}
        <ul className="flex flex-wrap gap-x-6 gap-y-2 empty:hidden">
          {safety && (
            <Remark
              icon={isSafe ? ShieldCheckIcon : ShieldAlertIcon}
              tone={isSafe ? undefined : "text-warning"}
            >
              {safety}
            </Remark>
          )}
          {checkedAt !== undefined && (
            <Remark icon={ScanSearchIcon}>
              {checkedAt ? (
                <>
                  Checked for damage <RelativeTime at={checkedAt} />
                </>
              ) : (
                "Not checked for damage yet"
              )}
            </Remark>
          )}
        </ul>
        <div className="mt-1 grid empty:hidden gap-x-10 gap-y-6 @3xl:grid-cols-2">
          {isSizeKnown && <Contents pool={pool} />}
          {pool.disks.length > 0 && (
            <Disks disks={pool.disks} machine={machine} />
          )}
        </div>
        {children}
      </div>
    </section>
  );
}

export function PoolCondition({ pool }: { pool: Pool }) {
  const level = poolLevel(pool);
  return (
    <span className="inline-flex shrink-0 items-center gap-1.5">
      {level ? (
        <LevelIcon level={level} />
      ) : (
        <CircleCheckIcon aria-hidden className="size-4 text-primary" />
      )}
      <span className={level ? "font-medium" : "text-muted-foreground"}>
        {conditions[pool.condition]}
      </span>
    </span>
  );
}

const conditions: Record<Pool["condition"], string> = {
  healthy: "Healthy",
  degraded: "Needs attention",
  failed: "Failed",
  unknown: "Unknown",
};

function Remark({
  icon: Icon,
  tone = "text-muted-foreground",
  children,
}: {
  icon: LucideIcon;
  tone?: string;
  children: ReactNode;
}) {
  return (
    <li className="flex items-start gap-2">
      <Icon aria-hidden className={cn("mt-0.5 size-4 shrink-0", tone)} />
      <span>{children}</span>
    </li>
  );
}

function PartTitle({ children }: { children: ReactNode }) {
  return <h4 className="mb-1.5 text-base font-semibold">{children}</h4>;
}

function Contents({ pool }: { pool: Pool }) {
  const contents = completeContents(pool);
  // Against the largest, not the whole pool, because small differences would vanish there.
  const largest = Math.max(...contents.map(({ bytes }) => bytes), 1);
  return (
    <div className="min-w-0">
      <PartTitle>Usage breakdown</PartTitle>
      {contents.length === 0 && (
        <p className="text-muted-foreground">Nothing yet</p>
      )}
      <ShowMore items={contents} limit={8} what="entries">
        {(shown) => (
          <ul>
            {shown.map((content, i) => (
              <ContentRow
                // Two disks that belong to no VM can have the same name.
                key={content.appId ?? content.vmId ?? `${content.label} ${i}`}
                content={content}
                part={content.bytes / largest}
              />
            ))}
          </ul>
        )}
      </ShowMore>
    </div>
  );
}

/** What takes the space, and the page about it. */
function useSubject({ label, appId, vmId, shareId }: Content) {
  const app = useDen("apps")?.find(({ id }) => id === appId);
  const vm = useDen("vms")?.find(({ id }) => id === vmId);
  const share = useDen("shares")?.find(({ id }) => id === shareId);
  const machine = useDen("machines")?.find(({ id }) => id === share?.machineId);
  // The folder of an app is often named differently from the app.
  if (app) return { name: app.name, href: appPath(app.id), app };
  if (vm) return { name: vm.name, href: vmPath(vm.id), icon: MonitorIcon };
  if (share && machine?.canChange) {
    return {
      name: label,
      href: changeSharePath(share.id),
      icon: FolderIcon,
    };
  }
  return { name: label };
}

const linkLook =
  "font-medium outline-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-ring";

/** The same width in every row, so that the numbers stay below each other. */
const Arrow = ({ isLink }: { isLink: boolean }) => (
  <span aria-hidden className="w-4 shrink-0 text-muted-foreground">
    {isLink && <ChevronRightIcon className="size-4" />}
  </span>
);

function ContentRow({ content, part }: { content: Content; part: number }) {
  const { name, href, app, icon: Icon } = useSubject(content);
  return (
    <li
      className={cn(
        "relative -mx-2 flex min-h-9 items-center gap-2.5 rounded-lg px-2 py-1 pointer-coarse:min-h-11",
        href && "transition-colors hover:bg-muted/60 active:bg-muted",
      )}
    >
      {app ? (
        <AppIcon name={name} src={app.icon} size="sm" />
      ) : (
        <span
          aria-hidden
          className="grid size-6 shrink-0 place-items-center text-muted-foreground"
        >
          {Icon ? (
            <Icon className="size-4" />
          ) : (
            <span className="size-2 rounded-full bg-foreground/20" />
          )}
        </span>
      )}
      <span className="min-w-0 grow [overflow-wrap:anywhere]">
        {href ? (
          <Link href={href} className={linkLook}>
            {name}
          </Link>
        ) : (
          name
        )}
      </span>
      <span
        aria-hidden
        className="h-1.5 w-16 shrink-0 overflow-hidden rounded-full @md:w-32"
      >
        <span
          className="block h-full min-w-0.5 rounded-full bg-foreground/35"
          style={{ width: `${part * 100}%` }}
        />
      </span>
      <span className="w-16 shrink-0 text-right">
        {formatBytes(content.bytes)}
      </span>
      <Arrow isLink={href !== undefined} />
    </li>
  );
}

const kinds: Record<Disk["kind"], string | undefined> = {
  hdd: "Hard disk",
  ssd: "SSD",
  unknown: undefined,
};

function Disks({
  disks,
  machine,
}: {
  disks: Disk[];
  machine: Machine | undefined;
}) {
  const known = machine?.system?.disks ?? [];
  // The one that needs a hand must not hide behind "Show all".
  const sorted = disks.toSorted(
    (a, b) =>
      Number(a.condition === "healthy") - Number(b.condition === "healthy"),
  );
  return (
    <div className="min-w-0">
      <PartTitle>
        {disks.length} {disks.length === 1 ? "disk" : "disks"}
      </PartTitle>
      <ShowMore items={sorted} limit={8} what="disks">
        {(shown) => (
          <ul>
            {shown.map((disk) => {
              const id = known.find(({ name }) => name === disk.name)?.id;
              return (
                <DiskRow
                  key={disk.name}
                  disk={disk}
                  href={machine && id && diskPath(machine.id, id)}
                />
              );
            })}
          </ul>
        )}
      </ShowMore>
    </div>
  );
}

function DiskRow({ disk, href }: { disk: Disk; href?: string }) {
  const { name, model, sizeBytes, kind, condition, temperatureC } = disk;
  const facts = [model, kinds[kind], sizeBytes > 0 && formatBytes(sizeBytes)];
  return (
    <li
      className={cn(
        "relative -mx-2 flex min-h-9 items-center gap-3 rounded-lg px-2 py-1.5",
        href && "transition-colors hover:bg-muted/60 active:bg-muted",
      )}
    >
      <div className="min-w-0 grow">
        <p className="font-medium [overflow-wrap:anywhere]">
          {href ? (
            <Link href={href} className={linkLook}>
              {name}
            </Link>
          ) : (
            name
          )}
        </p>
        <p className="text-[0.8125rem] text-muted-foreground [overflow-wrap:anywhere]">
          {facts.filter(Boolean).join(", ")}
        </p>
      </div>
      {condition === "healthy" ? (
        <span className="shrink-0 text-muted-foreground">
          {temperatureC !== undefined && `${temperatureC} °C`}
          <span className="sr-only">, healthy</span>
        </span>
      ) : (
        <span
          className={cn(
            "inline-flex shrink-0 items-center gap-1.5 font-medium",
            condition === "failed" ? "text-destructive" : "text-warning",
          )}
        >
          <LevelIcon level={condition === "failed" ? "critical" : "warning"} />
          {condition === "failed" ? "Failed" : "Has errors"}
        </span>
      )}
      <Arrow isLink={href !== undefined} />
    </li>
  );
}
