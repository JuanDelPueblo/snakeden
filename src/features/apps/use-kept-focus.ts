import { useEffect, useRef } from "react";
import { useRunningOperation } from "@/web/live.ts";

/** Marks what says how a change ended, where it takes the place of the page. */
export const outcomeMark = "data-outcome";

/** A question fades out before it gives the focus back. */
const patienceMs = 1000;

/**
 * Going back and removing take away the button that began them, and later the whole page. The focus would
 * fall to the start of the document then, so it goes to what says what happens now: the outcome if there
 * is one, or the title above the state of the app. `screen` names what the page shows.
 */
export function useKeptFocus(id: string, screen: string) {
  const operation = useRunningOperation(id);
  const running = operation?.id;
  const last = useRef<Element>(null);
  useEffect(() => {
    const note = ({ target }: FocusEvent) => {
      if (target instanceof Element) last.current = target;
    };
    document.addEventListener("focusin", note);
    return () => document.removeEventListener("focusin", note);
  }, []);

  useEffect(() => {
    const end = performance.now() + patienceMs;
    let frame = requestAnimationFrame(look);
    function look() {
      const title = document.querySelector<HTMLElement>("h1");
      const outcome = document.querySelector<HTMLElement>(`[${outcomeMark}]`);
      const { activeElement, body } = document;
      const isLost =
        activeElement === body && last.current?.isConnected === false;
      if (isLost || (outcome && activeElement === title)) {
        (outcome ?? title)?.focus({ preventScroll: true });
        // The steps are at the top, and the button can have been far below.
        if (running) scrollTo(0, 0);
      }
      if (performance.now() < end) frame = requestAnimationFrame(look);
    }
    return () => cancelAnimationFrame(frame);
  }, [running, screen]);
}
