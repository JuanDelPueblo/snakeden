import { cn } from "cn";
import {
  type CSSProperties,
  type ReactNode,
  type RefObject,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { Link } from "wouter";
import { TileMenu } from "./tile-menu.tsx";
import { doing } from "@/core/change-words.ts";
import type { App, Machine } from "@/core/types.ts";
import { AppIcon } from "@/web/components/app-icon.tsx";
import {
  StateBadge,
  StateMark,
  stateWord,
} from "@/web/components/state-badge.tsx";
import { Skeleton } from "@/web/components/ui/skeleton.tsx";
import { useDen, useRunningOperation } from "@/web/live.ts";
import { useLongPress } from "@/web/long-press.ts";
import { appPath } from "@/web/paths.ts";
import { useAreAppsOutdated } from "@/web/problems.ts";
import { isOff, type Tile } from "@/web/tiles.ts";

/**
 * As many columns as fit. Small groups share a row, and `dense` fills the gaps, so a homelab with many
 * small groups still fits on one screen. The keyboard follows what is seen where the browser can.
 * Each group is a card, and the tiles in it have no border, so that only the groups have edges.
 *
 * A group takes whole columns, and its edge takes no room from them. All the space is in the tiles, so they
 * stand below each other in every group.
 */
const gridLook =
  "grid grid-cols-(--grid) grid-flow-row-dense gap-2 [--columns:2] [--grid:repeat(var(--columns),minmax(0,1fr))] [reading-flow:grid-rows] @xs:[--columns:3] @lg:[--columns:4] @xl:[--columns:5] @2xl:gap-3 @2xl:[--columns:3] @5xl:[--columns:4]";

const groupLook =
  "relative min-w-0 rounded-2xl bg-card py-2 after:pointer-events-none after:absolute after:inset-0 after:rounded-2xl after:border after:border-border";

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
          <ul className="flex flex-wrap gap-x-1 px-0.5 @2xl:px-1.5">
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
                  <HiddenState app={app} isOffline={isOffline(machines, app)} />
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
      className="truncate px-2.5 pt-1 pb-1 text-sm font-semibold [grid-column:1/-1] @2xl:px-3.5"
    >
      {children}
    </h2>
  );
}

function TileItem({ tile, isOffline }: { tile: Tile; isOffline: boolean }) {
  const { name, url, description, icon, app, state } = tile;
  const isOld = useAreAppsOutdated();
  const operation = useRunningOperation(app?.id ?? "");
  /** Most tiles have nothing to say, because their app simply runs. */
  const isShown = state && (isOffline || operation || state !== "running");
  const isDead = isOff(state, isOffline);
  const [isPressed, setPressed] = useState(false);
  const item = useRef<HTMLLIElement>(null);
  useMouseMark(item);
  // A bookmark has nothing but its address, so the browser's own menu says more.
  const longPress = useLongPress(app && (() => setPressed(true)));
  const linkLook =
    "line-clamp-2 text-xs leading-tight font-medium [overflow-wrap:anywhere] outline-none after:absolute after:inset-x-1 after:inset-y-0 after:rounded-xl focus-visible:after:ring-2 focus-visible:after:ring-ring @2xl:line-clamp-1 @2xl:text-sm @2xl:leading-5";
  return (
    <li
      ref={item}
      {...longPress}
      className={cn(
        "group/tile relative isolate flex min-w-0 flex-col items-center gap-2 px-2 py-2 text-center @2xl:min-h-16 @2xl:flex-row @2xl:gap-3 @2xl:px-3.5 @2xl:text-left",
        "before:absolute before:inset-x-1 before:inset-y-0 before:-z-10 before:rounded-xl before:transition-colors has-[[data-opens]:hover]:before:bg-muted/60",
        app && "select-none [-webkit-touch-callout:none]",
      )}
    >
      <div className="relative shrink-0">
        <AppIcon
          name={name}
          src={icon}
          framed
          className={cn(isDead && "opacity-50 grayscale")}
        />
        {isShown && (
          <StateMark
            // An app that is being changed stops for a moment, and nobody wanted that.
            state={operation ? "starting" : state}
            isOffline={isOffline}
            isOld={isOld}
            className="absolute -right-1.5 -bottom-1.5"
          />
        )}
      </div>
      <div className="max-w-full min-w-0 @2xl:grow @2xl:pr-6">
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
        {isShown ? (
          // Where there is no room for the word, the sign on the picture has to do.
          <span className="sr-only text-[0.8125rem] leading-5 text-muted-foreground @2xl:not-sr-only @2xl:block @2xl:truncate">
            {operation && !isOffline
              ? doing(operation)
              : stateWord(state, isOffline, isOld)}
          </span>
        ) : (
          description && (
            <span className="hidden truncate text-[0.8125rem] leading-5 text-muted-foreground @2xl:block">
              {description}
            </span>
          )
        )}
      </div>
      {app && (
        // The button waits for a mouse or the keyboard. Until then it's a single point that no finger hits, in
        // the edge of the tile that the link leaves free. VoiceOver looks for what is at the place of a button
        // before it presses it, and would open the app if that were the link. Next to a picture without words
        // around it, the button is right beside that.
        <TileMenu
          tile={tile}
          app={app}
          isOffline={isOffline}
          isPressed={isPressed}
          onClose={() => setPressed(false)}
          focusAfter={() => item.current?.querySelector("a")}
          className="[--menu-at:max(0px,50%-3.875rem)] @2xl:[--menu-at:0.25rem] pointer-events-none absolute top-1/2 right-0 z-10 size-px overflow-hidden opacity-0 transition-[opacity,color] group-data-mouse/tile:pointer-events-auto group-data-mouse/tile:top-0 group-data-mouse/tile:right-(--menu-at) group-data-mouse/tile:size-11 group-data-mouse/tile:opacity-100 @2xl:group-data-mouse/tile:top-1/2 @2xl:group-data-mouse/tile:-translate-y-1/2 focus-visible:pointer-events-auto focus-visible:top-0 focus-visible:right-(--menu-at) focus-visible:size-11 focus-visible:opacity-100 @2xl:focus-visible:top-1/2 @2xl:focus-visible:-translate-y-1/2 data-popup-open:pointer-events-auto data-popup-open:top-0 data-popup-open:right-(--menu-at) data-popup-open:size-11 data-popup-open:opacity-100 @2xl:data-popup-open:top-1/2 @2xl:data-popup-open:-translate-y-1/2"
        />
      )}
    </li>
  );
}

/**
 * Marks an element with `data-mouse` while a mouse is over it. `:hover` also counts a finger on a device that
 * has both, and already when the browser looks for what the finger has hit.
 */
function useMouseMark(ref: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const element = ref.current!;
    const mark = ({ pointerType }: PointerEvent) =>
      element.toggleAttribute("data-mouse", pointerType === "mouse");
    const unmark = () => element.removeAttribute("data-mouse");
    element.addEventListener("pointerenter", mark);
    // The mouse can rest on a tile that a finger taps.
    element.addEventListener("pointerdown", mark);
    element.addEventListener("pointermove", mark);
    element.addEventListener("pointerleave", unmark);
    return () => {
      element.removeEventListener("pointerenter", mark);
      element.removeEventListener("pointerdown", mark);
      element.removeEventListener("pointermove", mark);
      element.removeEventListener("pointerleave", unmark);
    };
  }, [ref]);
}

/** Nothing while the app simply runs. */
function HiddenState({ app, isOffline }: { app: App; isOffline: boolean }) {
  const isOld = useAreAppsOutdated();
  if (app.state === "running" && !isOffline) return null;
  return (
    <StateBadge
      state={app.state}
      isOffline={isOffline}
      isOld={isOld}
      className="rounded-none bg-transparent p-0"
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
