import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import type { LogStream } from "./log-stream.ts";

/** A person this close to the end wants to be there. */
const nearEndPx = 24;

/**
 * Keeps the end of a log in view until the person scrolls up. Then the log holds still, and it goes on
 * when the person comes back to the end.
 */
export function useFollowing(stream: LogStream) {
  const scroller = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  /** Where the last scrolling ended, whoever did it. */
  const lastTop = useRef(0);

  const follow = useCallback(() => {
    const box = scroller.current;
    if (!box || stream.read().held) return;
    box.scrollTop = box.scrollHeight;
    lastTop.current = box.scrollTop;
  }, [stream]);

  useLayoutEffect(follow);
  // Lines get their real height only when they come into view, and the panel can change its size.
  useEffect(() => {
    const observer = new ResizeObserver(follow);
    observer.observe(content.current!);
    observer.observe(scroller.current!);
    return () => observer.disconnect();
  }, [follow]);

  function onScroll() {
    const box = scroller.current!;
    const moved = box.scrollTop - lastTop.current;
    lastTop.current = box.scrollTop;
    const toEnd = box.scrollHeight - box.scrollTop - box.clientHeight;
    const { held } = stream.read();
    if (held && moved > 0 && toEnd < nearEndPx) stream.release();
    else if (!held && moved < 0 && toEnd >= nearEndPx) stream.hold();
  }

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

  return { scroller, content, onScroll, reveal };
}
