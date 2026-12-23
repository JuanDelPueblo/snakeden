import { cn } from "cn";
import {
  ArrowUpRightIcon,
  EllipsisVerticalIcon,
  InfoIcon,
  type LucideIcon,
} from "lucide-react";
import {
  type MouseEvent,
  type ReactElement,
  type ReactNode,
  useRef,
} from "react";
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
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/web/components/ui/dropdown-menu.tsx";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "@/web/components/ui/sheet.tsx";
import { useDen } from "@/web/live.ts";
import { ignoreSecondTap } from "@/web/long-press.ts";
import { useCloseOnBack } from "@/web/navigation.ts";
import { appPath } from "@/web/paths.ts";
import { useAreAppsOutdated } from "@/web/problems.ts";
import { isOff, type Tile } from "@/web/tiles.ts";

/** Something to choose: a link, or a change of the app. */
type Entry = { label: string; icon: LucideIcon } & (
  { link: ReactElement; opensTab?: true } | { action: AppAction }
);

const rowLook =
  "flex min-h-12 w-full items-center gap-3 rounded-lg px-2 text-left text-base outline-none transition-colors hover:bg-muted/60 active:bg-muted focus-visible:ring-2 focus-visible:ring-ring aria-disabled:pointer-events-none aria-disabled:opacity-50 [&>svg]:size-5 [&>svg]:shrink-0 [&>svg]:text-muted-foreground";

/**
 * How the app of a tile is, the way to its page, and what can be done with it. A mouse and the keyboard get
 * a button for that, and a finger that stays on the tile gets the same as a sheet, where it's easy to reach.
 */
export function TileMenu({
  tile: { name, url, icon, state = "unknown" },
  app,
  isOffline,
  isPressed,
  onClose,
  focusAfter,
  className,
}: {
  tile: Tile;
  app: App;
  isOffline: boolean;
  /** A finger has asked for it. */
  isPressed: boolean;
  onClose: () => void;
  /** What gets the focus when the sheet closes. */
  focusAfter: () => HTMLElement | null | undefined;
  /** Where the button is, and when it can be seen. */
  className?: string;
}) {
  const { change, operation, disabled } = useAppChange(app);
  const machine = useDen("machines")?.find(({ id }) => id === app.machineId);
  const isOld = useAreAppsOutdated();
  const sheet = useRef<HTMLDivElement>(null);
  /** Waits until the sheet is gone, so that a question gets the focus and gives it back to the tile. */
  const chosen = useRef<AppAction>(undefined);
  useCloseOnBack(isPressed, onClose);

  /** The tile is for one part, and its app has others that change with it. */
  const isPart = name !== app.name;
  const actions = isOffline
    ? []
    : actionsOf(app).filter((one) => one !== "update" || app.updateAvailable);
  const entries: Entry[] = [
    {
      label: "App details",
      icon: InfoIcon,
      link: <Link href={appPath(app.id)} />,
    },
    ...(isOff(state, isOffline)
      ? []
      : [
          {
            label: `Open ${isPart ? name : "app"}`,
            icon: ArrowUpRightIcon,
            link: <a href={url} target="_blank" rel="noreferrer" />,
            opensTab: true as const,
          },
        ]),
    ...actions.map((action): Entry => {
      const isSettings = action === "update" && usesSettings(app);
      const { verb, icon } = isSettings ? settingsWords : actionWords[action];
      const label = isSettings
        ? settingsWords.label
        : `${verb} ${isPart ? app.name : "app"}`;
      return { label, icon, action };
    }),
  ];
  const describe = (entry: Entry): ReactNode => (
    <>
      <entry.icon aria-hidden />
      {entry.label}
      {"opensTab" in entry && (
        <span className="sr-only"> (opens in a new tab)</span>
      )}
    </>
  );
  const about = (
    <span className="mt-0.5 flex flex-wrap items-center gap-x-3 text-sm font-normal text-muted-foreground">
      {operation ? (
        <span className="inline-flex items-center gap-1.5">
          <Spinner className="text-primary" />
          {doing(operation)}
        </span>
      ) : (
        <StateBadge state={state} isOffline={isOffline} isOld={isOld} />
      )}
      <span>{isPart ? `${app.name} on ${machine?.name}` : machine?.name}</span>
    </span>
  );

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label={`Actions for ${name}`}
          className={cn(
            "grid place-items-center rounded-xl text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring data-popup-open:text-foreground",
            className,
          )}
        >
          <EllipsisVerticalIcon aria-hidden className="size-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent className="w-auto max-w-72 min-w-52">
          <DropdownMenuGroup>
            <DropdownMenuLabel className="text-sm text-foreground [overflow-wrap:anywhere]">
              {name}
              {about}
            </DropdownMenuLabel>
            <DropdownMenuSeparator />
            {entries.map((entry) => (
              <DropdownMenuItem
                key={entry.label}
                {...("link" in entry
                  ? { render: entry.link }
                  : { disabled, onClick: () => change(entry.action) })}
              >
                {describe(entry)}
              </DropdownMenuItem>
            ))}
          </DropdownMenuGroup>
        </DropdownMenuContent>
      </DropdownMenu>

      <Sheet
        open={isPressed}
        onOpenChange={(next) => !next && onClose()}
        onOpenChangeComplete={(isOpen) => {
          const action = chosen.current;
          chosen.current = undefined;
          if (!isOpen && action) change(action, undefined, focusAfter);
        }}
      >
        <SheetContent
          side="bottom"
          ref={sheet}
          // A finger has opened it, so no entry gets the ring that shows the place of the keyboard.
          initialFocus={sheet}
          finalFocus={() => focusAfter() ?? true}
          className="max-h-[85dvh] outline-none gap-0 rounded-t-2xl pb-[max(0.75rem,env(safe-area-inset-bottom))] select-none md:mx-auto md:max-w-md"
        >
          <SheetHeader className="flex-row items-center gap-3 pr-14 pb-3">
            <AppIcon name={name} src={icon} framed />
            <div className="min-w-0">
              <SheetTitle className="text-lg leading-6 [overflow-wrap:anywhere]">
                {name}
              </SheetTitle>
              {about}
            </div>
          </SheetHeader>
          <ul className="overflow-y-auto border-t px-2 pt-2">
            {entries.map((entry) => (
              <li key={entry.label}>
                {"link" in entry ? (
                  <entry.link.type
                    {...(entry.link.props as object)}
                    onClick={(event: MouseEvent) => {
                      ignoreSecondTap(event);
                      onClose();
                    }}
                    className={rowLook}
                  >
                    {describe(entry)}
                  </entry.link.type>
                ) : (
                  <button
                    type="button"
                    aria-disabled={disabled || undefined}
                    onClick={(event) => {
                      if (disabled) return;
                      ignoreSecondTap(event);
                      chosen.current = entry.action;
                      onClose();
                    }}
                    className={rowLook}
                  >
                    {describe(entry)}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </SheetContent>
      </Sheet>
    </>
  );
}
