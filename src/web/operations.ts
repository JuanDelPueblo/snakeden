import type { Operation } from "@/core/types.ts";
import { toast } from "@/web/components/ui/toast.tsx";
import { formatDuration } from "@/web/format.ts";
import { readDen, subscribe } from "@/web/live.ts";

/** Operations that were started here and haven't ended yet. */
const followed = new Set<string>();

/** Shows a toast when the operation ends. */
export function followOperation(id: string) {
  followed.add(id);
  announceFinished();
}

subscribe(announceFinished);

function announceFinished() {
  if (followed.size === 0) return;
  for (const operation of readDen().operations ?? []) {
    if (operation.status === "running" || !followed.delete(operation.id)) {
      continue;
    }
    const succeeded = operation.status === "succeeded";
    toast.add({
      type: succeeded ? "success" : "error",
      title: describeResult(operation),
      description: succeeded ? `Took ${took(operation)}.` : operation.problem,
      // A failure stays until someone has read it.
      timeout: succeeded ? 5000 : 0,
    });
  }
}

const done: Record<string, string> = {
  start: "started",
  stop: "stopped",
  restart: "restarted",
  update: "updated",
  run: "finished",
  apply: "applied",
};

/** One line on an operation that has ended, for example "Jellyfin restarted". */
export function describeResult({
  action,
  status,
  target,
  title,
}: Operation): string {
  const lowerTitle = title.charAt(0).toLowerCase() + title.slice(1);
  if (status === "failed") return `Couldn't ${lowerTitle}`;
  if (status === "interrupted") return `Didn't finish: ${lowerTitle}`;
  return done[action]
    ? `${target.name} ${done[action]}`
    : `Done: ${lowerTitle}`;
}

export function took({ startedAt, finishedAt }: Operation): string {
  return formatDuration(
    Date.parse(finishedAt ?? new Date().toISOString()) - Date.parse(startedAt),
  );
}
