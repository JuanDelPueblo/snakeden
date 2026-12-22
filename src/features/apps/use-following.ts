import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import type { LogStream } from "./log-stream.ts";

/** A person who scrolls down to this close to the end wants to be there. */
const nearEndPx = 24;
/** Browsers round positions, so the end can be a little off. */
const roundingPx = 2;

/**
 * Keeps the end of a log in view until the person scrolls up. Then the log holds still, and it goes on
 * when the person comes back to the end.
 */
export function useFollowing(stream: LogStream) {
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  /** Where the last scrolling ended, whoever did it. */
  const lastTop = useRef(0);

  /** Finds out whether a person has scrolled, and holds or releases the log. */
  const notice = useCallback(() => {
    const box = scroller.current!;
    const moved = box.scrollTop - lastTop.current;
    lastTop.current = box.scrollTop;
    const toEnd = box.scrollHeight - box.scrollTop - box.clientHeight;
    const { held } = stream.read();
    if (held && moved > 0 && toEnd < nearEndPx) stream.release();
    // When lines go away, the browser moves up too, but never past the end.
    else if (!held && moved < 0 && toEnd > roundingPx) stream.hold();
  }, [stream]);

  const follow = useCallback(() => {
    const box = scroller.current;
    if (!box || stream.read().held) return;
    // The browser reports scrolling only with the next frame. New lines can be drawn before that, and
    // would take the person back to the end.
    notice();
    if (stream.read().held) return;
    box.scrollTop = box.scrollHeight;
    lastTop.current = box.scrollTop;
  }, [stream, notice]);

  useLayoutEffect(follow);
  // Lines get their real height only when they come into view, and the panel can change its size.
  useEffect(() => {
    const observer = new ResizeObserver(follow);
    observer.observe(content.current!);
    observer.observe(scroller.current!);
    return () => observer.disconnect();
  }, [follow]);

  /** Brings a line to the middle. The log has to be held, or it runs away at once. */
  const reveal = useCallback((key: number) => {
    const show = () => {
      scroller.current
        ?.querySelector(`[data-key="${key}"]`)
        ?.scrollIntoView({ block: "center", inline: "nearest" });
      lastTop.current = scroller.current?.scrollTop ?? 0;
    };
    show();
    // The lines around it have their real height now, which can have moved it.
    requestAnimationFrame(show);
  }, []);

  return { scroller, content, onScroll: notice, reveal };
}
