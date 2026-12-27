import { cn } from "cn";
import {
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
 * Compact tiles in predictable columns. Full-width groups span all columns, and consecutive small
 * groups (1-2 tiles) pair side-by-side to avoid wide empty rows while keeping page and keyboard
 * order. Pictures have the same plate in every tile, and names wrap instead of being cut off.
 */
const tileGrid =
  "grid grid-cols-3 gap-1 px-0 @xs:gap-1.5 @xs:px-1 @md:grid-cols-4 @min-[40rem]:grid-cols-5 @min-[40rem]:gap-2 @min-[40rem]:px-1.5";

const compactTileGrid =
  "grid grid-cols-2 gap-1.5 px-0 @xs:px-1 @min-[40rem]:gap-2 @min-[40rem]:px-1.5";

const groupLook = "relative min-w-0";

type GroupData = { name: string | undefined; tiles: Tile[] };

function groupRuns(groups: GroupData[]): GroupData[][] {
  const runs: GroupData[][] = [];
  for (const group of groups) {
    const previous = runs.at(-1);
    if (group.tiles.length <= 2 && previous && previous[0]!.tiles.length <= 2) {
      previous.push(group);
    } else {
      runs.push([group]);
    }
  }
  return runs;
}

export function TileGroups({
  groups,
  hidden,
}: {
  groups: GroupData[];
  /** Apps that nobody opens, because they have no page. */
  hidden: App[];
}) {
  const machines = useDen("machines");
  const runs = groupRuns(groups);
  const groupName = (name: string | undefined) =>
    name ?? (groups.length === 1 ? "Apps" : "Other");
  return (
    <div className="flex flex-col gap-6 @min-[40rem]:gap-7">
      {runs.map((run) => {
        if (run.length === 1) {
          const { name, tiles } = run[0]!;
          return (
            <Group key={name ?? ""} name={groupName(name)}>
              <ul className={tileGrid}>
                {tiles.map((tile) => (
                  <TileItem
                    key={tile.key}
                    tile={tile}
                    isOffline={isOffline(machines, tile.app)}
                  />
                ))}
              </ul>
            </Group>
          );
        }
        return (
          <div
            key={run.map(({ name }) => name ?? "").join("\0")}
            className="grid items-start gap-6 @min-[34rem]:grid-cols-2 @min-[40rem]:gap-x-8"
          >
            {run.map(({ name, tiles }) => (
              <Group key={name ?? ""} name={groupName(name)}>
                <ul className={compactTileGrid}>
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
        );
      })}
      {hidden.length > 0 && (
        <section aria-labelledby="hidden-apps" className={groupLook}>
          <GroupName id="hidden-apps">In the background</GroupName>
          <ul className="flex flex-wrap gap-2 pt-1">
            {hidden.map((app) => (
              <li key={app.id} className="max-w-full min-w-0">
                <Link
                  href={appPath(app.id)}
                  className="flex min-h-8 items-center gap-2 rounded-lg border border-border/50 bg-card/60 px-2.5 py-1 text-muted-foreground transition-colors hover:border-border hover:bg-hover hover:text-foreground pointer-coarse:min-h-11"
                >
                  <AppIcon
                    name={app.name}
                    src={app.icon}
                    size="sm"
                    className="size-5"
                  />
                  <span className="min-w-0 [overflow-wrap:anywhere]">
                    {app.name}
                  </span>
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

function Group({ name, children }: { name: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className={groupLook}>
      <GroupName id={id}>{name}</GroupName>
      {children}
    </section>
  );
}

function GroupName({ id, children }: { id: string; children: ReactNode }) {
  return (
    <div className="mb-2 flex min-h-10 items-center border-b border-border/60 pb-2 pointer-coarse:min-h-11">
      <h2
        id={id}
        className="text-lg font-semibold tracking-tight [overflow-wrap:anywhere]"
      >
        {children}
      </h2>
    </div>
  );
}

function TileItem({ tile, isOffline }: { tile: Tile; isOffline: boolean }) {
  const { name, url, icon, app, state } = tile;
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
    "block w-full text-xs leading-tight font-medium [overflow-wrap:anywhere] outline-none after:absolute after:inset-x-0.5 @xs:after:inset-x-1 after:inset-y-0 after:rounded-xl focus-visible:after:ring-2 focus-visible:after:ring-ring @min-[40rem]:text-sm @min-[40rem]:leading-5";
  return (
    <li
      ref={item}
      {...longPress}
      className={cn(
        "group/tile relative isolate flex min-w-0 flex-col items-center gap-2 px-0.5 py-2 text-center @xs:px-2 @min-[40rem]:px-1.5 @min-[40rem]:py-2.5",
        "before:absolute before:inset-x-0.5 @xs:before:inset-x-1 before:inset-y-0 before:-z-10 before:rounded-xl before:transition-colors has-[[data-opens]:hover]:before:bg-hover",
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
      {/* Leave room for a live status so an app starting nearby cannot move a tap target. */}
      <div className="min-h-8 w-full min-w-0 @min-[40rem]:min-h-9.5">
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
        {isShown && (
          <span className="mt-0.5 block text-xs leading-tight text-muted-foreground [overflow-wrap:anywhere]">
            {operation && !isOffline
              ? doing(operation)
              : stateWord(state, isOffline, isOld)}
          </span>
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
          className="[--menu-at:max(0px,50%-3.875rem)] pointer-events-none absolute top-1/2 right-0 z-10 size-px overflow-hidden opacity-0 transition-[opacity,color] group-data-mouse/tile:pointer-events-auto group-data-mouse/tile:top-0 group-data-mouse/tile:right-(--menu-at) group-data-mouse/tile:size-11 group-data-mouse/tile:opacity-100 focus-visible:pointer-events-auto focus-visible:top-0 focus-visible:right-(--menu-at) focus-visible:size-11 focus-visible:opacity-100 data-popup-open:pointer-events-auto data-popup-open:top-0 data-popup-open:right-(--menu-at) data-popup-open:size-11 data-popup-open:opacity-100"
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
    <div role="status" className="flex flex-col gap-6 @min-[40rem]:gap-7">
      <span className="sr-only">Loading</span>
      {[0, 1].map((group) => (
        <div key={group} className={groupLook}>
          <div className="mb-2 flex min-h-10 items-center border-b border-border/60 pb-2 pointer-coarse:min-h-11">
            <Skeleton className="my-0.5 h-6 w-24" />
          </div>
          <div className={tileGrid}>
            {Array.from({ length: 6 }, (_, index) => (
              <div
                key={index}
                className="flex min-w-0 flex-col items-center gap-2 px-2 py-2 @min-[40rem]:px-1.5 @min-[40rem]:py-2.5"
              >
                <Skeleton className="size-12 rounded-xl" />
                <div className="flex min-h-8 w-full justify-center pt-0.5 @min-[40rem]:min-h-9.5">
                  <Skeleton className="h-3 w-14 rounded-sm" />
                </div>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
