import { cn } from "cn";
import {
  CircleCheckIcon,
  type LucideIcon,
  ScanSearchIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { Link } from "wouter";
import { completeContents, type Content, describeSafety } from "./words.ts";
import type { Disk, Machine, Pool } from "@/core/types.ts";
import { AppIcon } from "@/web/components/app-icon.tsx";
import { LevelIcon, ProblemNote } from "@/web/components/notes.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { ShowMore } from "@/web/components/show-more.tsx";
import { TextLink } from "@/web/components/text-link.tsx";
import { UsageBar } from "@/web/components/usage-bar.tsx";
import { poolParts } from "@/web/usage-parts.ts";
import { formatBytes } from "@/web/format.ts";
import { useDen } from "@/web/live.ts";
import { appPath, machinePath } from "@/web/paths.ts";
import { poolLevel } from "@/web/problems.ts";

export function PoolCard({
  pool,
  machine,
}: {
  pool: Pool;
  machine: Machine | undefined;
}) {
  const { id, name, problem, advice, usage, checkedAt } = pool;
  const safety = describeSafety(pool);
  const isSafe = pool.toleratesFailures > 0;
  // A pool that could not be opened since the den started has no size.
  const isSizeKnown = usage.totalBytes > 0;
  return (
    <SectionCard
      id={id}
      title={name}
      description={
        machine && (
          <TextLink href={machinePath(machine.id)}>{machine.name}</TextLink>
        )
      }
      action={<Condition pool={pool} />}
    >
      <div className="flex flex-col gap-4">
        {problem && (
          <ProblemNote level={poolLevel(pool)} title={problem}>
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
        <div className="mt-1 grid empty:hidden gap-x-10 gap-y-6 @3xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          {isSizeKnown && <Contents pool={pool} />}
          {pool.disks.length > 0 && <Disks disks={pool.disks} />}
        </div>
      </div>
    </SectionCard>
  );
}

function Condition({ pool }: { pool: Pool }) {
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
  return <h3 className="mb-1.5 font-medium">{children}</h3>;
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
            {shown.map((content) => (
              <ContentRow
                key={content.appId ?? content.label}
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

function ContentRow({
  content: { label, bytes, appId },
  part,
}: {
  content: Content;
  part: number;
}) {
  const app = useDen("apps")?.find(({ id }) => id === appId);
  // The folder of an app is often named differently from the app.
  const name = app?.name ?? label;
  return (
    <li
      className={cn(
        "relative -mx-2 flex min-h-9 items-center gap-2.5 rounded-lg px-2 py-1 pointer-coarse:min-h-11",
        app && "transition-colors hover:bg-muted/60",
      )}
    >
      {app ? (
        <AppIcon name={name} src={app.icon} size="sm" />
      ) : (
        <span aria-hidden className="grid size-6 shrink-0 place-items-center">
          <span className="size-2 rounded-full bg-foreground/20" />
        </span>
      )}
      <span className="min-w-0 grow [overflow-wrap:anywhere]">
        {app ? (
          <Link
            href={appPath(app.id)}
            className="font-medium outline-none after:absolute after:inset-0 after:rounded-lg focus-visible:after:ring-2 focus-visible:after:ring-ring"
          >
            {name}
          </Link>
        ) : (
          name
        )}
      </span>
      <span
        aria-hidden
        className="h-1.5 w-20 shrink-0 overflow-hidden rounded-full @md:w-32"
      >
        <span
          className="block h-full min-w-0.5 rounded-full bg-foreground/35"
          style={{ width: `${part * 100}%` }}
        />
      </span>
      <span className="w-16 shrink-0 text-right">{formatBytes(bytes)}</span>
    </li>
  );
}

const kinds: Record<Disk["kind"], string | undefined> = {
  hdd: "Hard disk",
  ssd: "SSD",
  unknown: undefined,
};

function Disks({ disks }: { disks: Disk[] }) {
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
            {shown.map((disk) => (
              <DiskRow key={disk.name} disk={disk} />
            ))}
          </ul>
        )}
      </ShowMore>
    </div>
  );
}

function DiskRow({ disk }: { disk: Disk }) {
  const { name, model, sizeBytes, kind, condition, temperatureC } = disk;
  const facts = [model, kinds[kind], sizeBytes > 0 && formatBytes(sizeBytes)];
  return (
    <li className="flex min-h-9 items-center justify-between gap-3 py-1.5">
      <div className="min-w-0">
        <p className="font-medium [overflow-wrap:anywhere]">{name}</p>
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
    </li>
  );
}
