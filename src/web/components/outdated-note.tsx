import type { ReactNode } from "react";
import type { Capability } from "@/core/types.ts";
import { ProblemNote } from "@/web/components/notes.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { useDen } from "@/web/live.ts";
import { findOutdated, type Outdated } from "@/web/problems.ts";

/** Says that what follows is how it was, and since when. */
export function OutdatedNote({
  machine,
  outdated: { reason, seenAt, problem },
}: {
  machine: string;
  outdated: Outdated;
}) {
  return (
    <ProblemNote
      title={
        reason === "offline"
          ? `${machine} is offline`
          : `Couldn't read the newest values from ${machine}`
      }
    >
      {problem}{" "}
      {seenAt ? (
        <>
          This is from <RelativeTime at={seenAt} />.
        </>
      ) : (
        "This may be old."
      )}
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
          : `Couldn't read anything from ${name}`
      }
    >
      {problem ?? "Check its power and network."}
    </ProblemNote>
  ));
}
