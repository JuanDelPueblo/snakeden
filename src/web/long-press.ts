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
  useEffect(() => () => clearTimeout(press.current?.timer), []);

  function giveUp() {
    if (!press.current) return;
    clearTimeout(press.current.timer);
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
      // A second finger means a gesture, such as zooming.
      if (!event.isPrimary) return giveUp();
      clearTimeout(press.current?.timer);
      press.current = undefined;
      if (!latest.current || event.pointerType === "mouse") return;
      const { clientX: x, clientY: y } = event;
      press.current = {
        ...{ x, y, isDown: true, isOver: false, hasOpened: false },
        timer: setTimeout(fire, holdMs),
      };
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

/**
 * When the finger goes up, some browsers still click on what is there: the link, or whatever has just opened
 * over it.
 */
function ignoreClick() {
  const ignore = (event: Event) => {
    // The keyboard and screen readers click without a pointer.
    if ((event as globalThis.MouseEvent).detail === 0) return;
    event.preventDefault();
    event.stopPropagation();
  };
  addEventListener("click", ignore, true);
  addEventListener(
    "pointerdown",
    () => removeEventListener("click", ignore, true),
    { capture: true, once: true },
  );
}
