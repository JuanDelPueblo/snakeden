import { cn } from "cn";
import { InfoIcon } from "lucide-react";
import { type CSSProperties, type ReactNode, useId } from "react";
import { Link } from "wouter";
import type { App, Machine, RunState } from "@/core/types.ts";
import { AppIcon } from "@/web/components/app-icon.tsx";
import { StateBadge } from "@/web/components/state-badge.tsx";
import { Skeleton } from "@/web/components/ui/skeleton.tsx";
import { useDen } from "@/web/live.ts";
import { appPath } from "@/web/paths.ts";
import { useAppsOutdated } from "@/web/problems.ts";
import { isOff, type Tile } from "@/web/tiles.ts";

/**
 * As many columns as fit. Small groups share a row, and `dense` fills the gaps, so a homelab with many
 * small groups still fits on one screen. The keyboard follows what is seen where the browser can.
 * Each group is a card, and the tiles in it have no border, so that only the groups have edges.
 */
const gridLook =
  "grid grid-cols-(--grid) grid-flow-row-dense gap-2 [--columns:2] [--grid:repeat(var(--columns),minmax(0,1fr))] [reading-flow:grid-rows] @xs:[--columns:3] @lg:[--columns:4] @xl:[--columns:5] @2xl:gap-3 @2xl:[--columns:3] @5xl:[--columns:4]";

const groupLook = "min-w-0 rounded-2xl border bg-card p-1.5";

const span = (count: number): CSSProperties => ({
  gridColumn: `span min(${count}, var(--columns))`,
});

export function TileGroups({
  groups,
  hidden,
}: {
  groups: { name: string | undefined; tiles: Tile[] }[];
  /** Apps that nobody opens, because they have no page. */
  hidden: App[];
}) {
  const machines = useDen("machines");
  return (
    <div className="flex flex-col gap-2 @2xl:gap-3">
      <div className={gridLook}>
        {groups.map(({ name, tiles }) => (
          <Group
            key={name ?? ""}
            name={name ?? (groups.length === 1 ? "Apps" : "Other")}
            style={span(tiles.length)}
          >
            <ul className="grid grid-cols-subgrid gap-y-1 [grid-column:1/-1]">
              {tiles.map((tile) => (
                <TileItem
                  key={tile.key}
                  tile={tile}
                  isOffline={isOffline(machines, tile.app)}
                />
              ))}
            </ul>
          </Group>
        ))}
      </div>
      {hidden.length > 0 && (
        <section aria-labelledby="hidden-apps" className={groupLook}>
          <GroupName id="hidden-apps">In the background</GroupName>
          <ul className="flex flex-wrap gap-x-1">
            {hidden.map((app) => (
              <li key={app.id} className="max-w-full">
                <Link
                  href={appPath(app.id)}
                  className="flex min-h-8 items-center gap-2 rounded-lg px-2 py-1 text-muted-foreground transition-colors hover:bg-muted/60 hover:text-foreground pointer-coarse:min-h-11"
                >
                  <AppIcon
                    name={app.name}
                    src={app.icon}
                    size="sm"
                    className="size-5"
                  />
                  <span className="truncate">{app.name}</span>
                  <TileState
                    state={app.state}
                    isOffline={isOffline(machines, app)}
                  />
                </Link>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

function isOffline(machines: Machine[] | undefined, app: App | undefined) {
  const machine = machines?.find(({ id }) => id === app?.machineId);
  return machine?.online === false;
}

function Group({
  name,
  style,
  children,
}: {
  name: string;
  style: CSSProperties;
  children: ReactNode;
}) {
  const id = useId();
  return (
    <section
      aria-labelledby={id}
      style={style}
      className={cn(groupLook, "grid grid-cols-subgrid content-start")}
    >
      <GroupName id={id}>{name}</GroupName>
      {children}
    </section>
  );
}

function GroupName({ id, children }: { id: string; children: ReactNode }) {
  return (
    <h2
      id={id}
      className="truncate px-1.5 pt-1 pb-1.5 text-sm font-semibold [grid-column:1/-1] @2xl:px-2.5"
    >
      {children}
    </h2>
  );
}

function TileItem({ tile, isOffline }: { tile: Tile; isOffline: boolean }) {
  const { name, url, description, icon, app } = tile;
  /** Most tiles have nothing to say, because their app simply runs. */
  const state = tile.state &&
    (isOffline || tile.state !== "running") && {
      state: tile.state,
      isOffline,
    };
  const isDead = isOff(tile.state, isOffline);
  const linkLook =
    "line-clamp-2 text-xs leading-tight font-medium [overflow-wrap:anywhere] outline-none after:absolute after:inset-0 after:rounded-xl focus-visible:after:ring-2 focus-visible:after:ring-ring @2xl:line-clamp-1 @2xl:text-sm @2xl:leading-5";
  return (
    <li className="group/tile relative flex min-w-0 flex-col gap-1.5 rounded-xl px-1.5 py-2 transition-colors has-[[data-opens]:hover]:bg-muted/60 @2xl:flex-row @2xl:items-center @2xl:min-h-[3.875rem] @2xl:gap-3 @2xl:p-2.5">
      <div className="relative shrink-0 self-start @2xl:self-center">
        <AppIcon
          name={name}
          src={icon}
          className={cn(isDead && "opacity-50 grayscale")}
        />
        {/* Where there is no room for a word, the shape of the state sits on the picture. */}
        {state && (
          <TileState
            {...state}
            iconOnly
            className="absolute -right-2 -bottom-1 rounded-full bg-card p-0.5 @2xl:hidden"
          />
        )}
      </div>
      <div className="min-w-0 @2xl:grow @2xl:pr-7">
        {isDead && app ? (
          <Link
            href={appPath(app.id)}
            title={name}
            data-opens
            className={linkLook}
          >
            <span className="sr-only">Details of </span>
            {name}
          </Link>
        ) : (
          <a
            href={url}
            target="_blank"
            rel="noreferrer"
            title={name}
            data-opens
            className={linkLook}
          >
            {name}
            <span className="sr-only"> (opens in a new tab)</span>
          </a>
        )}
        {(state || description) && (
          <div className="hidden h-5 items-center text-[0.8125rem] leading-5 text-muted-foreground @2xl:flex">
            {state ? (
              <TileState {...state} />
            ) : (
              <span className="truncate">{description}</span>
            )}
          </div>
        )}
      </div>
      {app && !isDead && (
        <Link
          href={appPath(app.id)}
          aria-label={`Details of ${name}`}
          className="absolute top-0 right-0 z-10 grid size-11 place-items-center rounded-xl text-muted-foreground/80 transition-colors hover:text-foreground @2xl:top-1/2 @2xl:-translate-y-1/2"
        >
          <InfoIcon aria-hidden className="size-4" />
        </Link>
      )}
    </li>
  );
}

/** Nothing while the app simply runs. */
function TileState({
  state,
  isOffline,
  iconOnly,
  className,
}: {
  state: RunState;
  isOffline: boolean;
  iconOnly?: boolean;
  className?: string;
}) {
  const isOld = useAppsOutdated() !== undefined;
  if (state === "running" && !isOffline) return null;
  return (
    <StateBadge
      state={state}
      isOffline={isOffline}
      isOld={isOld}
      iconOnly={iconOnly}
      className={cn("rounded-none bg-transparent p-0", className)}
    />
  );
}

export function TileSkeleton() {
  return (
    <div
      role="status"
      className={cn(gridLook, "animate-in fill-mode-both delay-300 fade-in-0")}
    >
      <span className="sr-only">Loading</span>
      {Array.from({ length: 12 }, (_, index) => (
        <Skeleton key={index} className="h-[4.25rem] rounded-xl" />
      ))}
    </div>
  );
}
