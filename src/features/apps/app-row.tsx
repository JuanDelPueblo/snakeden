import { cn } from "cn";
import {
  ArrowUpRightIcon,
  CircleArrowUpIcon,
  CircleCheckIcon,
  EllipsisVerticalIcon,
  ScrollTextIcon,
} from "lucide-react";
import type { App } from "@/core/types.ts";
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
import { actionWords, useAppChange, wordsFor } from "./actions.ts";
import { joinNames, partsOf } from "./describe.ts";
import { Marked } from "./marked.tsx";

/** One app in the list of all apps. */
export function AppRow({
  app,
  machine,
  pattern,
}: {
  app: App;
  machine: string;
  /** What to highlight. */
  pattern?: RegExp;
}) {
  const { change, operation, busy } = useAppChange(app);
  const parts = partsOf(app).map(({ label }) => label);
  const links = parts.length > 0 ? partsOf(app) : app.links.slice(0, 1);

  const isQuiet = app.state === "running" && !operation;
  const state = operation ? (
    <span className="inline-flex items-center gap-1.5 text-muted-foreground">
      <Spinner className="text-primary" />
      {wordsFor(operation).doing}
    </span>
  ) : (
    <StateBadge state={app.state} />
  );

  return (
    <ListRow
      href={appPath(app.id)}
      icon={<AppIcon name={app.name} src={app.icon} />}
      title={<Marked text={app.name} pattern={pattern} />}
      detail={
        <>
          {parts.length > 0 ? (
            <div>
              <Marked text={joinNames(parts)} pattern={pattern} />
            </div>
          ) : (
            app.description && (
              <div className="hidden md:block">{app.description}</div>
            )
          )}
          <div
            className={cn(
              "flex items-start gap-x-2 gap-y-0.5 md:hidden",
              !isQuiet && "flex-wrap",
            )}
          >
            {/* A phone has no room to repeat "Running" in nearly every row. */}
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
            <span className="min-w-0">{machine}</span>
          </div>
        </>
      }
      trailing={
        <div className="hidden shrink-0 grid-cols-[9rem_9rem] items-center gap-4 md:grid">
          <span title={machine} className="truncate text-muted-foreground">
            {machine}
          </span>
          <span>{state}</span>
        </div>
      }
      actions={
        <div className="flex items-center justify-end gap-1 md:w-34">
          {app.updateAvailable &&
            (app.actions.includes("update") || busy ? (
              <Button
                variant="outline"
                size="sm"
                className="max-[25rem]:px-2"
                disabled={busy}
                focusableWhenDisabled
                aria-label={`Update ${app.name}`}
                onClick={() => change("update")}
              >
                <span className="max-[25rem]:hidden">Update</span>
                <CircleArrowUpIcon className="hidden max-[25rem]:block" />
              </Button>
            ) : (
              <span className="text-muted-foreground">Update ready</span>
            ))}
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
              {app.actions.length > 0 && <DropdownMenuSeparator />}
              {app.actions.map((action) => {
                const { verb, icon: Icon } = actionWords[action];
                return (
                  <DropdownMenuItem
                    key={action}
                    disabled={busy}
                    onClick={() => change(action)}
                  >
                    <Icon />
                    {verb} app
                  </DropdownMenuItem>
                );
              })}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      }
    />
  );
}
