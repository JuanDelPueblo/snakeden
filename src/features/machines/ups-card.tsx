import { BatteryWarningIcon, PlugZapIcon, UnplugIcon } from "lucide-react";
import type { ReactNode } from "react";
import type { Ups } from "@/core/types.ts";
import { Fact, Facts } from "@/web/components/facts.tsx";
import { ProblemNote } from "@/web/components/notes.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { SectionCard } from "@/web/components/section-card.tsx";
import { UsageBar } from "@/web/components/usage-bar.tsx";
import { formatDuration, formatPercent } from "@/web/format.ts";

/** The battery that keeps a machine running for a while when the power fails. */
export function UpsCard({ ups, seen }: { ups: Ups; seen: ReactNode }) {
  const { name, problem, charge, runtimeSeconds, load } = ups;
  const onBattery = ups.power === "battery" && !problem;
  const hasFacts =
    (!onBattery && runtimeSeconds !== undefined) || load !== undefined;
  return (
    <SectionCard id="ups" title="UPS" description={seen || name}>
      <div className="flex flex-col gap-4">
        {problem ? <ProblemNote>{problem}</ProblemNote> : <Power ups={ups} />}
        {charge !== undefined && (
          <UsageBar label="Battery" value={charge / 100} />
        )}
        {hasFacts && (
          <Facts>
            {!onBattery && runtimeSeconds !== undefined && (
              <Fact name="Lasts without power">
                {formatDuration(Math.round(runtimeSeconds / 60) * 60_000)}
              </Fact>
            )}
            {load !== undefined && (
              <Fact name="Output in use">{formatPercent(load / 100)}</Fact>
            )}
          </Facts>
        )}
      </div>
    </SectionCard>
  );
}

function Power({
  ups: { power, since, isLow, needsNewBattery, runtimeSeconds },
}: {
  ups: Ups;
}) {
  const {
    icon: Icon,
    tone,
    text,
  } = {
    outlet: { icon: PlugZapIcon, tone: "text-primary", text: "Has power" },
    battery: {
      icon: isLow ? BatteryWarningIcon : UnplugIcon,
      tone: isLow ? "text-destructive" : "text-warning",
      text: isLow ? "Battery almost empty" : "Runs on battery",
    },
    unknown: {
      icon: UnplugIcon,
      tone: "text-muted-foreground",
      text: "Not known yet",
    },
  }[power];
  return (
    <div className="flex flex-col gap-3">
      <p className="flex items-start gap-1.5">
        <Icon aria-hidden className={`mt-0.5 size-4 shrink-0 ${tone}`} />
        <span>
          <span className="font-medium">
            {text}
            {power === "battery" &&
              runtimeSeconds !== undefined &&
              `, ${formatDuration(Math.round(runtimeSeconds / 60) * 60_000)} left`}
          </span>
          {power === "battery" && since && (
            <span className="text-muted-foreground">
              , power went off <RelativeTime at={since} />
            </span>
          )}
        </span>
      </p>
      {needsNewBattery && <ProblemNote>Needs a new battery</ProblemNote>}
    </div>
  );
}
