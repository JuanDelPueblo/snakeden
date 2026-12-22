import {
  CircleArrowUpIcon,
  type LucideIcon,
  PlayIcon,
  RotateCwIcon,
  SquareIcon,
} from "lucide-react";
import type { App, AppAction, Operation } from "@/core/types.ts";
import { send, useAction } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { useRunningOperation } from "@/web/live.ts";
import { alsoAffected, interrupts } from "./describe.ts";

const path = "/api/apps/action";

export const actionWords: Record<
  AppAction,
  { verb: string; doing: string; done: string; icon: LucideIcon }
> = {
  start: {
    verb: "Start",
    doing: "Starting",
    done: "Started",
    icon: PlayIcon,
  },
  restart: {
    verb: "Restart",
    doing: "Restarting",
    done: "Restarted",
    icon: RotateCwIcon,
  },
  stop: {
    verb: "Stop",
    doing: "Stopping",
    done: "Stopped",
    icon: SquareIcon,
  },
  update: {
    verb: "Update",
    doing: "Updating",
    done: "Updated",
    icon: CircleArrowUpIcon,
  },
};

export const wordsFor = ({ action }: Operation) =>
  actionWords[action as AppAction];

/**
 * Changes an app. It asks first when the action interrupts an app that runs: stopping, restarting and
 * updating do. Starting never does, and neither does updating an app that is stopped.
 */
export function useAppChange(app: App) {
  const plain = useAction(path);
  const operation = useRunningOperation(app.id);

  function change(action: AppAction) {
    const body = { id: app.id, action };
    if (!interrupts(app, action)) {
      void plain.run(body);
      return;
    }
    const { verb } = actionWords[action];
    confirm({
      title: `${verb} ${app.name}?`,
      description: alsoAffected(app, action),
      action: `${verb} app`,
      destructive: action === "stop",
      run: () => send(path, body),
    });
  }

  return { change, operation, busy: plain.pending || operation !== undefined };
}
