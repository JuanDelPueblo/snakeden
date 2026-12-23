import {
  type DragEvent,
  type MouseEvent,
  type PointerEvent,
  useEffect,
  useRef,
} from "react";

/** As long as Android and iOS wait by default. */
const holdMs = 500;
/** A finger never stays quite still. From here on, it wants to scroll. */
const mostPixels = 10;

type Press = {
  x: number;
  y: number;
  timer: ReturnType<typeof setTimeout>;
  /** Stops listening for a second finger. */
  end: AbortController;
  isDown: boolean;
  /** The person wanted something else, such as to scroll. */
  isOver: boolean;
  hasOpened: boolean;
};

/**
 * Lets a finger or a pen that stays on something open a menu. The browser then neither opens the link under
 * the finger nor its own menu for it. A mouse keeps everything as it is, also on a device that has both.
 * Give the handlers to the element, and leave `open` out where there is nothing to open.
 */
export function useLongPress(open: (() => void) | undefined) {
  const press = useRef<Press>(undefined);
  const latest = useRef(open);
  latest.current = open;
  useEffect(() => giveUp, []);

  function giveUp() {
    if (!press.current) return;
    clearTimeout(press.current.timer);
    press.current.end.abort();
    press.current.isOver = true;
  }

  function fire() {
    const { current } = press;
    if (!current || current.isOver || current.hasOpened) return;
    clearTimeout(current.timer);
    current.hasOpened = true;
    ignoreClick();
    // Some browsers only allow this after the first tap on a page, and Safari doesn't have it.
    navigator.vibrate?.(10);
    latest.current?.();
  }

  /** React also tells about what happens in a menu that the element has opened, wherever that is. */
  const isInside = ({ currentTarget, target }: MouseEvent) =>
    currentTarget.contains(target as Node);

  return {
    onPointerDown(event: PointerEvent) {
      if (!isInside(event)) return;
      if (!event.isPrimary) return;
      giveUp();
      press.current = undefined;
      if (!latest.current || event.pointerType === "mouse") return;
      const { clientX: x, clientY: y } = event;
      const end = new AbortController();
      press.current = {
        ...{ x, y, isDown: true, isOver: false, hasOpened: false },
        ...{ timer: setTimeout(fire, holdMs), end },
      };
      // A second finger means a gesture, such as zooming, wherever it is.
      addEventListener(
        "pointerdown",
        (other) => (other as globalThis.PointerEvent).isPrimary || giveUp(),
        {
          ...{ capture: true, signal: end.signal },
        },
      );
    },
    onPointerMove({ clientX, clientY }: PointerEvent) {
      if (!press.current?.isDown) return;
      const { x, y } = press.current;
      if (Math.hypot(clientX - x, clientY - y) > mostPixels) giveUp();
    },
    onPointerUp() {
      giveUp();
      if (press.current) press.current.isDown = false;
    },
    /** The browser has taken over, because the page scrolls. */
    onPointerCancel() {
      giveUp();
      if (press.current) press.current.isDown = false;
    },
    onContextMenu(event: MouseEvent) {
      const { pointerType } = event.nativeEvent as globalThis.PointerEvent;
      const isTouch = pointerType
        ? pointerType !== "mouse"
        : press.current?.isDown;
      if (!isTouch || !latest.current || !isInside(event)) return;
      event.preventDefault();
      // Whoever has set a shorter time on the device gets it.
      fire();
    },
    /** Otherwise, the link comes along with the finger. */
    onDragStart(event: DragEvent) {
      if (press.current?.isDown) event.preventDefault();
    },
  };
}

/** What a browser makes of a tap. The first one would also move the focus. */
const parts = ["mousedown", "click"] as const;

/** Lets nothing hear of the taps that `isMeant` picks, until `signal` ends that. */
function ignoreTaps(
  signal: AbortSignal,
  isMeant: (event: globalThis.MouseEvent) => boolean,
) {
  const ignore = (event: globalThis.MouseEvent) => {
    // The keyboard and screen readers click without a pointer.
    if (event.detail === 0 || !isMeant(event)) return;
    event.preventDefault();
    event.stopPropagation();
  };
  for (const part of parts) {
    addEventListener(part, ignore, { capture: true, signal });
  }
}

/**
 * When the finger goes up, some browsers still click on what is there: the link, or whatever has just opened
 * over it.
 */
function ignoreClick() {
  const end = new AbortController();
  ignoreTaps(end.signal, () => true);
  addEventListener("pointerdown", () => end.abort(), {
    ...{ capture: true, signal: end.signal },
  });
}

const secondTapMs = 700;
const samePlacePixels = 40;

/**
 * Call it for a tap that closes what lies over the page. A second one in the same place, by somebody who isn't
 * sure about the first, would hit whatever comes up there. Taps elsewhere still count.
 */
export function ignoreSecondTap({ clientX, clientY, detail }: MouseEvent) {
  if (detail === 0) return;
  ignoreTaps(
    AbortSignal.timeout(secondTapMs),
    (event) =>
      Math.hypot(event.clientX - clientX, event.clientY - clientY) <
      samePlacePixels,
  );
}
