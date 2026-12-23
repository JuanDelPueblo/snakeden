import { describeChange } from "@/core/change-words.ts";
import type { Operation } from "@/core/types.ts";
import { toast } from "@/web/components/ui/toast.tsx";
import { formatDuration } from "@/web/format.ts";
import { readDen, subscribe } from "@/web/live.ts";
import {
  appSettingsPath,
  automationsPath,
  backupsPath,
  installPath,
  targetPath,
} from "@/web/paths.ts";

const restorePage = `${backupsPath}/restore`;

/** Operations that were started here and haven't ended yet. */
const followed = new Set<string>();

/** Shows a toast when the operation ends. */
export function followOperation(id: string) {
  followed.add(id);
  announceFinished();
}

/** For a page that shows the end of this one itself. */
export function forgetOperation(id: string) {
  followed.delete(id);
}

subscribe(announceFinished);

function announceFinished() {
  if (followed.size === 0) return;
  for (const operation of readDen().operations ?? []) {
    if (operation.status === "running" || !followed.delete(operation.id)) {
      continue;
    }
    if (isOnScreen(operation)) continue;
    const succeeded = operation.status === "succeeded";
    const isGood = succeeded || operation.status === "stopped";
    toast.add({
      type: isGood ? "success" : "error",
      title: describeChange(operation),
      description: succeeded ? `Took ${took(operation)}.` : operation.problem,
      // A failure stays until someone has read it.
      timeout: isGood ? 5000 : 0,
    });
  }
}

/**
 * The page of an app, a VM, a machine or the automations shows how a change ended by itself, unless the logs
 * cover it. The page of an app's settings shows only what failed, and is left otherwise.
 */
function isOnScreen({ action, target, status }: Operation): boolean {
  const { pathname, search } = location;
  if (target.kind === "app" && pathname === appSettingsPath(target.id)) {
    return status !== "succeeded";
  }
  // The form of an automation stays, and shows how it ended.
  if (
    /^(add|change)-automation$/.test(action) &&
    pathname.startsWith(`${automationsPath}/`)
  ) {
    return true;
  }
  // The page that installs an app stays until its end.
  if (action === "install" && pathname.startsWith(`${installPath()}/`)) {
    return true;
  }
  // Restoring shows its steps and its end next to the backups.
  if (action.startsWith("restore") && pathname === restorePage) return true;
  // The page of a machine closes when it is gone.
  if (action === "remove" && status === "succeeded") return false;
  return (
    target.kind !== "config" && pathname === targetPath(target) && search === ""
  );
}

/** For example "12 sec". */
export function took({ startedAt, finishedAt }: Operation): string {
  return formatDuration(
    Date.parse(finishedAt ?? new Date().toISOString()) - Date.parse(startedAt),
  );
}
