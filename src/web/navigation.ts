import { useEffect, useRef, useState } from "react";
import { navigate } from "wouter/use-browser-location";

/** The pages inside of a backup differ only in what follows the address. Everywhere else, that is a detail. */
const isInBackup = () => location.pathname === "/storage/backups/restore";
const currentPage = () =>
  location.pathname + (isInBackup() ? location.search : "");

let path = currentPage();
const currentAddress = () =>
  location.pathname + location.search + location.hash;
let address = currentAddress();
let navigated = false;
let wentBack = false;
let returningFrom:
  { address: string; path: string; section?: string } | undefined;
/** The page that led to this one, as long as going back leads there. */
let cameFrom: { path: string; section?: string } | undefined;

// wouter turns every change of address into one of these events.
for (const type of ["pushState", "replaceState", "popstate"]) {
  addEventListener(type, () => {
    const next = currentPage();
    const previous = address;
    address = currentAddress();
    if (next === path) return;
    returningFrom =
      type === "popstate"
        ? {
            address: previous,
            path,
            section: cameFrom?.path === next ? cameFrom.section : undefined,
          }
        : undefined;
    // A folder can appear both in Shares and in the pool breakdown.
    cameFrom =
      type === "pushState"
        ? {
            path,
            section: document.activeElement
              ?.closest("main a[href]")
              ?.closest("[id]")?.id,
          }
        : undefined;
    path = next;
    navigated = true;
    wentBack = type === "popstate";
    // The browser itself restores the place when a person goes back.
    if (type === "pushState") scrollTo(0, 0);
  });
}

/** Says once per navigation that a new page has come up. */
export function takeNavigation(): boolean {
  const taken = navigated;
  navigated = false;
  return taken;
}

/** Whether this page came up with Back or Forward. It needs its full height at once to be in its place. */
export const cameWithBack = (): boolean => wentBack;

/**
 * Goes back in the history if that leads to this page, which then is as the person left it, with its
 * filter and its place. Answers false when it doesn't.
 */
export function goBackTo(page: string): boolean {
  // An address with something behind it may have a step of its own, such as open logs.
  if (cameFrom?.path !== page.split("#")[0]) return false;
  if (location.search !== "" && !isInBackup()) return false;
  history.back();
  return true;
}

/** The browser restores the scroll position after Back. Resume on the link that opened the detail page. */
export function useReturnToLink(ready: boolean, page: string) {
  useEffect(() => {
    if (!ready || !returningFrom) return;
    // Several rows can open different parts of the same page.
    const links = Array.from(
      document.querySelectorAll<HTMLAnchorElement>("main a[href]"),
    );
    const { address, path, section } = returningFrom;
    const matches = links.filter((a) => a.getAttribute("href") === address);
    const link =
      (section && matches.find((a) => a.closest("[id]")?.id === section)) ??
      matches[0] ??
      links.find((a) => a.getAttribute("href") === path);
    if (!link) return;
    const frame = requestAnimationFrame(() => {
      link.focus({ preventScroll: true });
      link.scrollIntoView({ block: "nearest" });
    });
    return () => cancelAnimationFrame(frame);
  }, [ready, page]);
}

function placeInAddress(): string {
  try {
    return decodeURIComponent(location.hash.slice(1));
  } catch {
    // Somebody has changed it by hand.
    return "";
  }
}

/**
 * The place on the page that the address names after "#", scrolled into view as soon as `isReady` says that
 * it exists. A link to another place on the same page moves the focus there too, and gives a new `visit`, so
 * that the place can open once more.
 */
export function usePlace(
  isReady: boolean,
  { focusOnEntry = false } = {},
): { id: string; visit: number } {
  const wasReady = useRef(isReady);
  const [place, setPlace] = useState(() => ({
    id: placeInAddress(),
    visit: 0,
  }));
  useEffect(() => {
    const onLink = () =>
      setPlace(({ visit }) => ({ id: placeInAddress(), visit: visit + 1 }));
    // The first leads to another page, which can be of the same kind, and the second stays on this one.
    addEventListener("pushState", onLink);
    addEventListener("replaceState", onLink);
    addEventListener("popstate", onLink);
    return () => {
      removeEventListener("pushState", onLink);
      removeEventListener("replaceState", onLink);
      removeEventListener("popstate", onLink);
    };
  }, []);
  useEffect(() => {
    const { id, visit } = place;
    if (!isReady || !id) return;
    // The browser itself finds the old place again after Back, but only on a page that has its height at once.
    if (visit === 0 && wentBack && wasReady.current) return;
    const found = document.getElementById(id);
    if (!found) return;
    found.scrollIntoView();
    // After a navigation, the heading of the page has the focus.
    if (visit === 0 && !focusOnEntry) return;
    found.tabIndex = -1;
    found.focus({ preventScroll: true });
  }, [isReady, place, focusOnEntry]);
  return place;
}

/** What TypeScript doesn't know yet. Chromium hands it the Back button of a phone. */
declare const CloseWatcher:
  (new () => EventTarget & { destroy: () => void }) | undefined;

/**
 * Lets Back close what lies over the page. Where the browser can't do that, Back leaves the page, and
 * what belonged to it goes too.
 */
export function useCloseOnBack(open: boolean, close: () => void) {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!open) return;
    const onBack = () => latest.current();
    const watcher =
      typeof CloseWatcher === "undefined" ? undefined : new CloseWatcher();
    watcher?.addEventListener("close", onBack);
    addEventListener("popstate", onBack);
    return () => {
      watcher?.destroy();
      removeEventListener("popstate", onBack);
    };
  }, [open]);
}

/**
 * Asks before anything leaves the page while `active` is set: a link, the search, the Back button, and
 * closing or reloading the tab, where the browser asks by itself. `ask` gets what really leaves. `above`
 * is the page to go to when the tab began with this one, so that Back leads nowhere. A page with several
 * steps gives `stepBack` while there is one to go back to, and then Back does that.
 */
export function useLeaveQuestion(
  active: boolean,
  above: string,
  ask: (leave: () => void) => void,
  stepBack?: () => void,
) {
  const latest = useRef({ active, ask, stepBack });
  latest.current = { active, ask, stepBack };

  useEffect(() => {
    const here = location.pathname;
    const { pushState } = history;
    let isLeaving = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const needsAnswer = () => latest.current.active && !isLeaving;
    history.pushState = function (state, unused, url) {
      const target = new URL(url ?? "", location.href);
      const go = () => pushState.call(history, state, unused, url);
      if (!needsAnswer() || target.pathname === here) return go();
      latest.current.ask(() => {
        isLeaving = true;
        go();
      });
    };
    // Back can't be stopped, so it finds a second entry for the same page on top of the first.
    const onBack = () => {
      if (location.pathname !== here || history.state?.guard) return;
      if (latest.current.stepBack) {
        addGuard();
        return latest.current.stepBack();
      }
      if (!needsAnswer()) return history.back();
      addGuard();
      latest.current.ask(() => {
        isLeaving = true;
        history.go(-2);
        timer = setTimeout(() => navigate(above, { replace: true }), 300);
      });
    };
    const onUnload = (event: BeforeUnloadEvent) => {
      if (needsAnswer()) event.preventDefault();
    };
    addEventListener("popstate", onBack);
    addEventListener("beforeunload", onUnload);
    return () => {
      clearTimeout(timer);
      history.pushState = pushState;
      removeEventListener("popstate", onBack);
      removeEventListener("beforeunload", onUnload);
    };
  }, [above]);

  const isGuarded = active || stepBack !== undefined;
  useEffect(() => {
    if (isGuarded && !history.state?.guard) addGuard();
  }, [isGuarded]);
}

const addGuard = () => history.pushState({ guard: true }, "", location.href);

/** Leaves a page that is done for the one above it, so that Back doesn't lead to it again. */
export function leaveTo(page: string) {
  const steps = history.state?.guard ? 2 : 1;
  if (cameFrom?.path === page.split("#")[0]) history.go(-steps);
  else navigate(page, { replace: true });
}

/** Opens a page of the app, or another site in a new tab. */
export function open(address: string) {
  if (address.startsWith("/")) navigate(address);
  else window.open(address, "_blank", "noopener,noreferrer");
}
