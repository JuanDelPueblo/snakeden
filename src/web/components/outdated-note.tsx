import { ProblemNote } from "@/web/components/notes.tsx";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import type { Outdated } from "@/web/problems.ts";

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
