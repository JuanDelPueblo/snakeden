import type { ReactNode } from "react";
import type { Capability } from "@/core/types.ts";
import { ProblemNote } from "@/web/components/notes.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { useDen } from "@/web/live.ts";
import {
  findOutdated,
  findSilent,
  type Outdated,
  useAppsOutdated,
} from "@/web/problems.ts";

/** Says that what follows is how it was, and since when. */
export function OutdatedNote({
  machine,
  outdated,
}: {
  /** Leave it out for what comes from no single machine, such as the list of all apps. */
  machine?: string;
  outdated: Outdated;
}) {
  const { reason, problem } = outdated;
  return (
    <ProblemNote
      title={
        reason === "offline"
          ? `${machine} is offline`
          : `Couldn't load what is new${machine ? ` on ${machine}` : ""}`
      }
    >
      {problem} <LastSeen outdated={outdated} />.
    </ProblemNote>
  );
}

/** The same in words that also fit below a heading. */
export const LastSeen = ({ outdated: { seenAt } }: { outdated: Outdated }) => (
  <>Last seen {seenAt ? <RelativeTime at={seenAt} /> : "a while ago"}</>
);

/** The same for everything that comes with the apps. */
export function AppsOutdatedNote({ className }: { className?: string }) {
  const outdated = useAppsOutdated();
  if (!outdated) return null;
  return (
    <div className={className}>
      <OutdatedNote outdated={outdated} />
    </div>
  );
}

/** Shows its children, which say that there are no apps or the like, only where that is true. */
export function NoneLoaded({
  what,
  children,
}: {
  /** For example "automations". */
  what: string;
  children: ReactNode;
}) {
  const outdated = useAppsOutdated();
  const [silent] = findSilent(useDen("connections"));
  if (!outdated && silent) {
    return silent.state === "connecting" ? (
      <ProblemNote level="info">SnakeDen is still connecting.</ProblemNote>
    ) : (
      <ProblemNote title={`Couldn't load ${what}`}>
        {silent.problem}
      </ProblemNote>
    );
  }
  if (!outdated) return children;
  return (
    <ProblemNote title={`Couldn't load ${what}`}>
      {outdated.problem}
    </ProblemNote>
  );
}

/**
 * Shows its children, which say that there is nothing. But "nothing" isn't true for a machine that
 * has never answered, so then this says what is wrong with it.
 */
export function NothingFrom({
  capability,
  children,
}: {
  capability: Capability;
  children: ReactNode;
}) {
  const alerts = useDen("alerts");
  const connections = useDen("connections");
  const machines = useDen("machines") ?? [];
  const silent = machines
    .filter(({ capabilities }) => capabilities.includes(capability))
    .flatMap(({ id, name }) => {
      const outdated = findOutdated(id, { alerts, connections, machines });
      return outdated ? { id, name, ...outdated } : [];
    });
  if (silent.length === 0) return children;
  return silent.map(({ id, name, reason, problem }) => (
    <ProblemNote
      key={id}
      title={
        reason === "offline"
          ? `${name} is offline`
          : `Couldn't load anything from ${name}`
      }
    >
      {problem ?? "Check its power and network."}
    </ProblemNote>
  ));
}
