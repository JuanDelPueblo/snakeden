import { cn } from "cn";
import { TriangleAlertIcon } from "lucide-react";
import type { BackupItem, BackupRun } from "@/core/types.ts";
import { RelativeTime } from "@/web/components/relative-time.tsx";
import { Spinner } from "@/web/components/spinner.tsx";

type Copy = BackupItem["copies"][number];

/** What the run of now does with an item in one place. */
export function runWords({ state, percent }: BackupRun): string {
  if (state === "uploading") {
    // The number and its sign stay on one line.
    return percent === undefined
      ? "Backing up"
      : `Backing up, ${percent}\u00a0%`;
  }
  return {
    waiting: "Waiting",
    uploaded: "Uploaded, not checked yet",
    failed: "Couldn't back up",
  }[state];
}

/** What to say about one place. A run never hides the good copy from before. */
export const copyParts = ({ at, run }: Copy) => ({
  ...(at && { at }),
  ...(run ? { words: runWords(run) } : !at && { words: "No backup yet" }),
});

/** The same without what runs. */
export const withoutRuns = (item: BackupItem): BackupItem => ({
  ...item,
  copies: item.copies.map(({ run: _, ...copy }) => copy),
});

/** The last good copy of an item in one place, and what runs there now. */
export function CopyState({
  copy,
  isStacked = false,
}: {
  copy: Copy;
  /** The run goes below the time, not next to it. */
  isStacked?: boolean;
}) {
  const { at, words } = copyParts(copy);
  const state = copy.run?.state;
  return (
    <>
      {at && <RelativeTime at={at} />}
      {at && words && !isStacked && " · "}
      {words && (
        <span
          className={cn(
            isStacked && "block",
            state === "failed" && "font-medium text-warning",
          )}
        >
          {state === "uploading" && (
            <Spinner className="mr-1.5 inline size-3.5 align-[-0.15em] text-primary" />
          )}
          {state === "failed" && (
            <TriangleAlertIcon
              aria-hidden
              className="mr-1.5 inline size-3.5 align-[-0.15em]"
            />
          )}
          {words}
        </span>
      )}
    </>
  );
}
