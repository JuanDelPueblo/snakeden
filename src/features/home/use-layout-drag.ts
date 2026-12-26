import { type PointerEvent, useEffect, useRef, useState } from "react";
import type { Place } from "./layout.ts";

type Point = { x: number; y: number };
type Drag = Point & { from: Place; to?: Place };
type Press = Point & { from: Place; pointer: number; active: boolean };

/** The grid reflows with the available width. Use its actual positions, including wrapped names. */
function destination({ x, y }: Point, from: Place): Place | undefined {
  const group = document
    .elementFromPoint(x, y)
    ?.closest<HTMLElement>("[data-home-section]");
  if (!group) return;
  const section = Number(group.dataset.homeSection);
  if (from.tile === undefined) return { section };

  const items = [...group.querySelectorAll<HTMLElement>("[data-home-tile]")];
  // Dropping on another tile within a section takes its place. Between sections
  // the side of the target tile picks before or after.
  for (const [index, item] of items.entries()) {
    const rect = item.getBoundingClientRect();
    if (y < rect.top) return { section, tile: index };
    if (y > rect.bottom) continue;
    if (x < rect.left + rect.width / 2) return { section, tile: index };
    if (x <= rect.right && section === from.section)
      return { section, tile: index };
    const next = items[index + 1];
    if (!next || next.getBoundingClientRect().top >= rect.bottom)
      return { section, tile: index + 1 };
  }
  return { section, tile: items.length };
}

/** Tapping a handle opens the position dialog. A drag commits only at pointer-up. */
export function useLayoutDrag(drop: (from: Place, to: Place) => void) {
  const press = useRef<Press | undefined>(undefined);
  const point = useRef<Point>({ x: 0, y: 0 });
  const [drag, setDrag] = useState<Drag>();
  const skipClick = useRef(false);
  const frame = useRef(0);

  function end() {
    press.current = undefined;
    cancelAnimationFrame(frame.current);
    setDrag(undefined);
  }

  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") end();
    };
    addEventListener("keydown", escape);
    addEventListener("blur", end);
    return () => {
      cancelAnimationFrame(frame.current);
      removeEventListener("keydown", escape);
      removeEventListener("blur", end);
    };
  }, []);

  function track() {
    const current = press.current;
    if (!current?.active) return;
    const { y } = point.current;
    // Leave room for the header and the save bar, also in a short landscape window.
    const edge = Math.min(108, innerHeight / 4);
    const delta = y < edge ? y - edge : Math.max(0, y - (innerHeight - edge));
    if (delta)
      scrollBy(
        0,
        Math.sign(delta) * Math.min(18, Math.ceil(Math.abs(delta) / 4)),
      );
    const { from } = current;
    setDrag({ ...point.current, from, to: destination(point.current, from) });
    frame.current = delta ? requestAnimationFrame(track) : 0;
  }

  function handle(from: Place, open: () => void) {
    return {
      onPointerDown(event: PointerEvent<HTMLButtonElement>) {
        if (!event.isPrimary || event.button !== 0) return;
        skipClick.current = false;
        event.currentTarget.setPointerCapture(event.pointerId);
        press.current = {
          from,
          pointer: event.pointerId,
          x: event.clientX,
          y: event.clientY,
          active: false,
        };
      },
      onPointerMove(event: PointerEvent<HTMLButtonElement>) {
        const current = press.current;
        if (!current || current.pointer !== event.pointerId) return;
        const { clientX: x, clientY: y } = event;
        if (!current.active && Math.hypot(x - current.x, y - current.y) < 7)
          return;
        current.active = true;
        skipClick.current = true;
        point.current = { x, y };
        if (!frame.current) frame.current = requestAnimationFrame(track);
      },
      onPointerUp(event: PointerEvent<HTMLButtonElement>) {
        const current = press.current;
        if (!current || current.pointer !== event.pointerId) return;
        end();
        if (!current.active) return;
        const to = destination({ x: event.clientX, y: event.clientY }, from);
        if (to) drop(from, to);
      },
      onLostPointerCapture(event: PointerEvent<HTMLButtonElement>) {
        if (event.pointerId === press.current?.pointer) end();
      },
      onClick(event: { detail: number }) {
        if (!skipClick.current || !event.detail) open();
        skipClick.current = false;
      },
    };
  }
  return { drag, handle };
}
