import {
  CircleArrowUpIcon,
  type LucideIcon,
  PlayIcon,
  RotateCwIcon,
  SlidersHorizontalIcon,
  SquareIcon,
} from "lucide-react";
import { alsoInstalled } from "@/core/drivers.ts";
import type { App, AppAction } from "@/core/types.ts";
import { send, useAction } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { useRunningOperation } from "@/web/live.ts";
import { useAreAppsOutdated } from "@/web/problems.ts";
import {
  aboutUpdate,
  alsoAffected,
  hasOnlyBlocked,
  interrupts,
  nextUpdate,
} from "./describe.ts";

const path = "/api/apps/action";

export const actionWords: Record<
  AppAction,
  { verb: string; icon: LucideIcon }
> = {
  start: { verb: "Start", icon: PlayIcon },
  restart: { verb: "Restart", icon: RotateCwIcon },
  stop: { verb: "Stop", icon: SquareIcon },
  update: { verb: "Update", icon: CircleArrowUpIcon },
};

/** Whether "update" would only start the app again with settings that Git has already. */
export const usesSettings = (app: App): boolean =>
  nextUpdate(app)?.settings === true;

/** The words for "update" then. */
export const settingsWords = {
  verb: "Use",
  label: "Use new settings",
  icon: SlidersHorizontalIcon,
};

/**
 * The actions that an app offers now, always in the same order. While its version and its data may not fit
 * together, there is nothing to do but to finish going back. After that, there is nothing to update to.
 */
export const actionsOf = (app: App): AppAction[] =>
  app.undo?.unfinished
    ? []
    : (Object.keys(actionWords) as AppAction[]).filter(
        (action) =>
          app.actions.includes(action) &&
          (action !== "update" || !hasOnlyBlocked(app)),
      );

/**
 * Changes an app. It asks first when the action interrupts an app that runs: stopping, restarting and
 * updating do. Starting never does, and neither does updating an app that is stopped. It also asks when
 * the new version is a major one or stays on hold, or when Git has more that comes along.
 */
export function useAppChange(app: App) {
  const plain = useAction(path);
  const operation = useRunningOperation(app.id);

  function change(action: AppAction, version = nextUpdate(app)) {
    const update = action === "update" ? version : undefined;
    const otherChanges = alsoInstalled(app, action);
    const body = {
      id: app.id,
      action,
      // The den refuses when it has something else by now.
      ...(update && { update: { id: update.id, commit: update.commit } }),
      otherChanges: otherChanges?.id,
    };
    const about =
      action === "update"
        ? aboutUpdate(app, update)
        : otherChanges && "Git has changes for this app. They'll be installed.";
    const isPlain = update
      ? !update.major && !otherChanges
      : about === undefined;
    if (!interrupts(app, action) && isPlain) {
      void plain.run(body);
      return;
    }
    const { verb } = actionWords[action];
    const restart = interrupts(app, action) ? "Restart" : "Start";
    confirm({
      title: update?.settings
        ? `${restart} ${app.name} with its new settings?`
        : `${verb} ${app.name}?`,
      description:
        [about, alsoAffected(app, action)].filter(Boolean).join(" ") ||
        undefined,
      action: `${update?.settings ? restart : verb} app`,
      destructive: action === "stop",
      run: () => send(path, body),
    });
  }

  const busy = plain.pending || operation !== undefined;
  // The page says why nothing can be done while the system behind the apps can't be reached.
  const disabled = useAreAppsOutdated() || busy;
  return { change, operation, busy, disabled };
}
