import { cn } from "cn";
import {
  CircleCheckIcon,
  CircleHelpIcon,
  type LucideIcon,
  OctagonAlertIcon,
  ScanSearchIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  TriangleAlertIcon,
} from "lucide-react";
import { type ReactNode, useId } from "react";
import { Link } from "wouter";
import { completeContents, type Content, describeSafety } from "./words.ts";
import type { Disk, Machine, Pool } from "@/core/types.ts";
import { AppIcon } from "@/web/components/app-icon.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { ShowMore } from "@/web/components/show-more.tsx";
import { UsageBar } from "@/web/components/usage-bar.tsx";
import { formatBytes } from "@/web/format.ts";
import { useDen } from "@/web/live.ts";
import { appPath, machinePath } from "@/web/paths.ts";

export function PoolCard({
  pool,
  machine,
}: {
  pool: Pool;
  machine: Machine | undefined;
}) {
  const { id, name, condition, problem, usage, checkedAt } = pool;
  const title = useId();
  const safety = describeSafety(pool);
  const isSafe = pool.toleratesFailures > 0;
  return (
    <section
      id={id}
      aria-labelledby={title}
      className="@container scroll-mt-20 rounded-2xl border bg-card p-4 md:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <div className="min-w-0">
          <h2
            id={title}
            className="text-lg font-semibold [overflow-wrap:anywhere]"
          >
            {name}
          </h2>
          {machine && (
            <Link
              href={machinePath(machine.id)}
              className="text-muted-foreground underline-offset-3 hover:text-foreground hover:underline"
            >
              {machine.name}
            </Link>
          )}
        </div>
        <Condition condition={condition} />
      </div>
      {problem && (
        <ProblemNote
          className="mt-3"
          level={
            condition === "failed" || (condition === "degraded" && !isSafe)
              ? "critical"
              : "warning"
          }
        >
          {problem}
        </ProblemNote>
      )}
      <UsageBar className="mt-4" label="Space in use" usage={usage} />
      <ul className="mt-4 flex flex-wrap gap-x-6 gap-y-2">
        {safety && (
          <Fact
            icon={isSafe ? ShieldCheckIcon : ShieldAlertIcon}
            tone={isSafe ? undefined : "text-warning"}
          >
            {safety}
          </Fact>
        )}
        <Fact icon={ScanSearchIcon}>
          {checkedAt ? (
            <>
              Checked for damage <RelativeTime at={checkedAt} />
            </>
          ) : (
            "No check for damage on record"
          )}
        </Fact>
      </ul>
      <div className="mt-5 grid gap-x-10 gap-y-6 @3xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <Contents pool={pool} />
        <Disks disks={pool.disks} />
      </div>
    </section>
  );
}

const conditions: Record<
  Pool["condition"],
  { label: string; icon: LucideIcon; tone: string }
> = {
  healthy: { label: "Healthy", icon: CircleCheckIcon, tone: "text-primary" },
  degraded: {
    label: "Needs attention",
    icon: TriangleAlertIcon,
    tone: "text-warning",
  },
  failed: { label: "Failed", icon: OctagonAlertIcon, tone: "text-destructive" },
  unknown: { label: "Unknown", icon: CircleHelpIcon, tone: "" },
};

function Condition({ condition }: { condition: Pool["condition"] }) {
  const { label, icon: Icon, tone } = conditions[condition];
  return (
    <span className="inline-flex items-center gap-1.5 font-medium">
      <Icon aria-hidden className={cn("size-4", tone)} />
      {label}
    </span>
  );
}

function Fact({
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
      <PartTitle>What takes the space</PartTitle>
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
          {condition === "failed" ? (
            <OctagonAlertIcon aria-hidden className="size-4" />
          ) : (
            <TriangleAlertIcon aria-hidden className="size-4" />
          )}
          {condition === "failed" ? "Failed" : "Unknown"}
        </span>
      )}
    </li>
  );
}
