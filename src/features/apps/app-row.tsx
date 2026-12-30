import { cn } from "cn";
import {
  ArrowUpRightIcon,
  CircleCheckIcon,
  EllipsisVerticalIcon,
  ScrollTextIcon,
} from "lucide-react";
import { memo } from "react";
import { doing } from "@/core/change-words.ts";
import type { App } from "@/core/types.ts";
import { describeApp, partsOf } from "@/web/apps.ts";
import { AppIcon } from "@/web/components/app-icon.tsx";
import { ListRow } from "@/web/components/list.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { StateBadge } from "@/web/components/state-badge.tsx";
import { Button } from "@/web/components/ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu.tsx";
import { open } from "@/web/navigation.ts";
import { appPath } from "@/web/paths.ts";
import { useAreAppsOutdated } from "@/web/problems.ts";
import {
  actionLabel,
  actionsOf,
  actionWords,
  settingsWords,
  useAppChange,
  usesSettings,
} from "./actions.ts";
import { nextUpdate, updateLabel } from "./describe.ts";
import { Marked } from "./marked.tsx";
import { Versions } from "./updates.tsx";

/** One app in the list of all apps, which can be long. Give it only what it shows. */
export const AppRow = memo(function AppRow({
  app,
  machineName,
  isOffline,
  pattern,
  explainsUpdate = false,
}: {
  app: App;
  machineName: string;
  isOffline: boolean;
  /** What to highlight. */
  pattern?: RegExp;
  /** Also say why an update is on hold. */
  explainsUpdate?: boolean;
}) {
  const { change, operation, busy, disabled, isChanging } = useAppChange(app);
  const parts = partsOf(app);
  const links = parts.length > 0 ? parts : app.links.slice(0, 1);
  const description = describeApp(app);
  const actions = actionsOf(app);
  const hasNewSettings = usesSettings(app);
  const { verb: updateVerb, icon: UpdateIcon } = hasNewSettings
    ? settingsWords
    : actionWords.update;
  const update = nextUpdate(app) ?? app.updates?.[0];

  const hasUpdate = !!(app.updateAvailable || app.updates);
  // New settings and a version that Git has already aren't waiting while they are being installed.
  const isArriving = isChanging && update?.accepted === true;
  const canUpdate = (app.updateAvailable && actions.includes("update")) || busy;
  const isOld = useAreAppsOutdated();
  const isQuiet = app.state === "running" && !operation && !isOffline && !isOld;
  const state = operation ? (
    <span className="inline-flex items-center gap-1.5 text-muted-foreground">
      <Spinner className="text-primary" />
      {doing(operation)}
    </span>
  ) : (
    <StateBadge state={app.state} isOffline={isOffline} isOld={isOld} />
  );

  const updateButton = hasUpdate && canUpdate && (
    <Button
      variant="outline"
      size="sm"
      disabled={disabled}
      focusableWhenDisabled
      aria-label={
        hasNewSettings
          ? `Use the new settings of ${app.name}`
          : `Update ${app.name}`
      }
      onClick={() => change("update")}
    >
      <UpdateIcon />
      {updateVerb}
    </Button>
  );

  return (
    <ListRow
      href={appPath(app.id)}
      icon={<AppIcon name={app.name} src={app.icon} />}
      title={<Marked text={app.name} pattern={pattern} />}
      detail={
        <>
          {description && (
            // A narrow row has no room for it, except when it says what is in the app.
            <div className={cn(parts.length === 0 && "hidden @3xl:block")}>
              <Marked text={description} pattern={pattern} />
            </div>
          )}
          <div
            className={cn(
              "flex items-start gap-x-2 gap-y-0.5 @3xl:hidden",
              !isQuiet && "flex-wrap",
            )}
          >
            {/* And none to repeat "Running" on nearly every line. */}
            {isQuiet ? (
              <CircleCheckIcon
                role="img"
                aria-label="Running"
                aria-hidden={undefined}
                className="mt-0.5 size-4 shrink-0 text-primary"
              />
            ) : (
              state
            )}
            <span className="min-w-0">{machineName}</span>
          </div>
          {update && !(isArriving && update.settings) && (
            <Versions update={update} />
          )}
          {hasUpdate && !canUpdate && !isArriving && (
            <div>{updateLabel(app)}</div>
          )}
          {explainsUpdate && update?.problem && <div>{update.problem}</div>}
          {updateButton && (
            <div className="relative z-10 mt-2 min-[26rem]:hidden">
              {updateButton}
            </div>
          )}
        </>
      }
      trailing={
        <div className="hidden shrink-0 grid-cols-[9rem_9rem] items-center gap-4 @3xl:grid">
          <span title={machineName} className="truncate text-muted-foreground">
            {machineName}
          </span>
          <span>{state}</span>
        </div>
      }
      actions={
        <div className="flex items-center justify-end gap-2 @3xl:w-34">
          {updateButton && (
            <div className="max-[26rem]:hidden">{updateButton}</div>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`More for ${app.name}`}
                  className="text-muted-foreground"
                />
              }
            >
              <EllipsisVerticalIcon />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-auto min-w-44">
              {links.map(({ label, url }) => (
                <DropdownMenuItem
                  key={url}
                  render={<a href={url} target="_blank" rel="noreferrer" />}
                >
                  <ArrowUpRightIcon />
                  Open {parts.length > 0 ? label : "app"}
                </DropdownMenuItem>
              ))}
              <DropdownMenuItem onClick={() => open(`${appPath(app.id)}?logs`)}>
                <ScrollTextIcon />
                Show logs
              </DropdownMenuItem>
              {actions.length > 0 && <DropdownMenuSeparator />}
              {actions.map((action) => {
                const isSettings = action === "update" && hasNewSettings;
                const { icon: Icon } = actionWords[action];
                return (
                  <DropdownMenuItem
                    key={action}
                    disabled={disabled}
                    onClick={() => change(action)}
                  >
                    {isSettings ? <UpdateIcon /> : <Icon />}
                    {actionLabel(app, action)}
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      }
    />
  );
});
