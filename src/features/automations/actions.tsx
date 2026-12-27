import {
  CirclePauseIcon,
  CirclePlayIcon,
  EllipsisVerticalIcon,
  PencilIcon,
  Trash2Icon,
} from "lucide-react";
import { useLocation } from "wouter";
import type { App, Automation } from "@/core/types.ts";
import { send, useAction } from "@/web/api.ts";
import { confirm } from "@/web/components/confirm.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu.tsx";
import { useDen, useRunningOperation } from "@/web/live.ts";
import { leaveTo } from "@/web/navigation.ts";
import { automationsPath, changeAutomationPath } from "@/web/paths.ts";

/** Whether its automations can be changed here: they are in Git, and its machine knows how. */
export const canEdit = (app: App | undefined): app is App =>
  app?.automations !== undefined && app.settingsInGit !== undefined;

export function removeAutomation({
  id,
  name,
  leaves = false,
}: {
  id: string;
  name: string;
  /** The page is about this automation. */
  leaves?: boolean;
}) {
  confirm({
    title: `Remove ${name}?`,
    action: "Remove automation",
    destructive: true,
    async run() {
      await send("/api/automations/remove", { id });
      if (leaves) setTimeout(() => leaveTo(automationsPath));
    },
  });
}

/** What can be done with an automation besides running it. */
export function AutomationMenu({
  automation,
  disabled,
}: {
  automation: Automation;
  disabled: boolean;
}) {
  const { id, name, shortName = name, isOff, appId, builds } = automation;
  const app = useDen("apps")?.find((one) => one.id === appId);
  const operation = useRunningOperation(appId ?? "");
  const [, navigate] = useLocation();
  const toggle = useAction("/api/automations/switch");
  if (!canEdit(app)) return null;
  const isChanging =
    toggle.pending || operation?.action.endsWith("-automation") === true;
  const change = () => navigate(changeAutomationPath(id));
  const { schedule, waitsFor } = automation;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            size="icon-sm"
            variant="outline"
            disabled={disabled || operation !== undefined || toggle.pending}
            focusableWhenDisabled
            aria-label={`More for ${name}`}
          />
        }
      >
        {isChanging ? <Spinner /> : <EllipsisVerticalIcon />}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto min-w-44">
        <DropdownMenuItem onClick={change}>
          <PencilIcon />
          Edit
        </DropdownMenuItem>
        {(isOff || schedule || waitsFor) && (
          <DropdownMenuItem
            onClick={() => toggle.run({ id, on: isOff === true })}
          >
            {isOff ? <CirclePlayIcon /> : <CirclePauseIcon />}
            Turn {isOff ? "on" : "off"}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem
          variant="destructive"
          onClick={() =>
            // The page asks for the image that the app uses afterwards.
            builds ? change() : removeAutomation({ id, name: shortName })
          }
        >
          <Trash2Icon />
          Remove
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
