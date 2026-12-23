import { ArrowUpRightIcon, InfoIcon } from "lucide-react";
import { useRef } from "react";
import { Link } from "wouter";
import { doing } from "@/core/change-words.ts";
import type { App, AppAction } from "@/core/types.ts";
import {
  actionsOf,
  actionWords,
  settingsWords,
  useAppChange,
  usesSettings,
} from "@/features/apps/actions.ts";
import { AppIcon } from "@/web/components/app-icon.tsx";
import { Spinner } from "@/web/components/spinner.tsx";
import { StateBadge } from "@/web/components/state-badge.tsx";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/web/components/ui/sheet.tsx";
import { useDen } from "@/web/live.ts";
import { useCloseOnBack } from "@/web/navigation.ts";
import { appPath } from "@/web/paths.ts";
import { useAreAppsOutdated } from "@/web/problems.ts";
import { isOff, type Tile } from "@/web/tiles.ts";

const rowLook =
  "flex min-h-12 w-full items-center gap-3 rounded-lg px-2 text-left text-base outline-none transition-colors hover:bg-muted/60 active:bg-muted focus-visible:ring-2 focus-visible:ring-ring aria-disabled:pointer-events-none aria-disabled:opacity-50 [&>svg]:size-5 [&>svg]:shrink-0 [&>svg]:text-muted-foreground";

/** What a long press on a tile opens: how the app is, the way to its page, and what can be done with it. */
export function TileMenu({
  tile: { name, url, icon, state = "unknown" },
  app,
  isOffline,
  open,
  onClose,
  focusAfter,
}: {
  tile: Tile;
  app: App;
  isOffline: boolean;
  open: boolean;
  onClose: () => void;
  focusAfter: () => HTMLElement | null | undefined;
}) {
  const { change, operation, disabled } = useAppChange(app);
  const machine = useDen("machines")?.find(({ id }) => id === app.machineId);
  const isOld = useAreAppsOutdated();
  /** Waits until the menu is gone, so that a question gets the focus and gives it back to the tile. */
  const chosen = useRef<AppAction>(undefined);
  useCloseOnBack(open, onClose);

  const actions = isOffline
    ? []
    : actionsOf(app).filter((one) => one !== "update" || app.updateAvailable);
  const isPart = name !== app.name;
  return (
    <Sheet
      open={open}
      onOpenChange={(next) => !next && onClose()}
      onOpenChangeComplete={(isOpen) => {
        const action = chosen.current;
        chosen.current = undefined;
        if (!isOpen && action) change(action);
      }}
    >
      <SheetContent
        side="bottom"
        finalFocus={() => focusAfter() ?? true}
        className="max-h-[85dvh] gap-0 rounded-t-2xl pb-[max(0.75rem,env(safe-area-inset-bottom))] select-none md:mx-auto md:max-w-md"
      >
        <SheetHeader className="flex-row items-center gap-3 pr-14 pb-3">
          <AppIcon name={name} src={icon} framed />
          <div className="min-w-0">
            <SheetTitle className="text-lg leading-6 [overflow-wrap:anywhere]">
              {name}
            </SheetTitle>
            <div className="mt-0.5 flex flex-wrap items-center gap-x-3 text-muted-foreground">
              {operation ? (
                <span className="inline-flex items-center gap-1.5">
                  <Spinner className="text-primary" />
                  {doing(operation)}
                </span>
              ) : (
                <StateBadge state={state} isOffline={isOffline} isOld={isOld} />
              )}
              <span>
                {isPart ? `${app.name} on ${machine?.name}` : machine?.name}
              </span>
            </div>
          </div>
        </SheetHeader>
        <ul className="overflow-y-auto border-t px-2 pt-2">
          <li>
            <Link href={appPath(app.id)} onClick={onClose} className={rowLook}>
              <InfoIcon aria-hidden />
              App details
            </Link>
          </li>
          {!isOff(state, isOffline) && (
            <li>
              <a
                href={url}
                target="_blank"
                rel="noreferrer"
                onClick={onClose}
                className={rowLook}
              >
                <ArrowUpRightIcon aria-hidden />
                Open {isPart ? name : "app"}
                <span className="sr-only"> (opens in a new tab)</span>
              </a>
            </li>
          )}
          {actions.map((action) => {
            const isSettings = action === "update" && usesSettings(app);
            const { verb, icon: Icon } = isSettings
              ? settingsWords
              : actionWords[action];
            return (
              <li key={action}>
                <button
                  type="button"
                  aria-disabled={disabled || undefined}
                  onClick={() => {
                    if (disabled) return;
                    chosen.current = action;
                    onClose();
                  }}
                  className={rowLook}
                >
                  <Icon aria-hidden />
                  {isSettings
                    ? settingsWords.label
                    : `${verb} ${isPart ? app.name : "app"}`}
                </button>
              </li>
            );
          })}
        </ul>
      </SheetContent>
    </Sheet>
  );
}
