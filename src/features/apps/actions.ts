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

/** With every proposal on hold, the update action applies the version already in Git. */
export function actionLabel(app: App, action: AppAction) {
  if (action === "update") {
    if (usesSettings(app)) return settingsWords.label;
    if (app.updates?.length && !nextUpdate(app))
      return "Apply version from Git";
  }
  return `${actionWords[action].verb} app`;
}

/** The actions that an app offers now, always in the same order. */
export const actionsOf = (app: App): AppAction[] =>
  (Object.keys(actionWords) as AppAction[]).filter((action) =>
    app.actions.includes(action),
  );

/**
 * Changes an app. It asks first when the action interrupts an app that runs: stopping, restarting and
 * updating do. Starting never does, and neither does updating an app that is stopped. It also asks when
 * the new version is a major one, an unclear one or stays on hold, or when Git has more that comes along.
 */
export function useAppChange(app: App) {
  const plain = useAction(path);
  const operation = useRunningOperation(app.id);

  function change(
    action: AppAction,
    version = nextUpdate(app),
    /** What gets the focus after the question, where the button for the action is gone by then. */
    focusAfter?: () => HTMLElement | null | undefined,
  ) {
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
      ? !update.failedBefore && !update.major && !update.unsure && !otherChanges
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
      action: update?.settings ? `${restart} app` : actionLabel(app, action),
      destructive: action === "stop",
      run: () => send(path, body),
      focusAfter,
    });
  }

  const busy = plain.pending || operation !== undefined;
  // The page says why nothing can be done while the system behind the apps can't be reached.
  const disabled = useAreAppsOutdated() || busy;
  /** Whether something is being done with the app. A machine says so also when the den knows of none. */
  const isChanging = operation !== undefined || app.isBusy === true;
  return { change, operation, busy, disabled, isChanging };
}
