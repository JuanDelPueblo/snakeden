/** Installing the app, and moving to a new version of it. */
import { useSyncExternalStore } from "react";
import { toast } from "@/web/components/ui/toast.tsx";
import { readDen, subscribe } from "@/web/live.ts";

/** Chromium's event for its install prompt. TypeScript doesn't know it. */
type InstallEvent = Event & { prompt: () => Promise<{ outcome: string }> };

let installEvent: InstallEvent | undefined;
const listeners = new Set<() => void>();

function setInstallEvent(event: InstallEvent | undefined) {
  installEvent = event;
  for (const listener of listeners) listener();
}

addEventListener("beforeinstallprompt", (event) => {
  // Without this, Android shows its own banner at a moment that nobody asked for.
  event.preventDefault();
  setInstallEvent(event as InstallEvent);
});
addEventListener("appinstalled", () => setInstallEvent(undefined));

/** The function that shows the browser's install prompt, while the browser offers one. */
export function useInstall(): (() => Promise<void>) | undefined {
  const event = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => installEvent,
  );
  if (!event) return undefined;
  return async () => {
    await event.prompt();
    // The browser accepts each event only once.
    setInstallEvent(undefined);
  };
}

export function isInstalled(): boolean {
  return matchMedia("(display-mode: standalone)").matches;
}

/** Keeps the number on the icon of the installed app right while a page is open. */
export function startAppBadge() {
  let shown: number | undefined;
  subscribe(() => {
    const unread = readDen().notifications?.unread ?? 0;
    if (unread === shown || !("setAppBadge" in navigator)) return;
    shown = unread;
    const done =
      unread > 0 ? navigator.setAppBadge(unread) : navigator.clearAppBadge();
    done.catch(() => {});
  });
}

/** What pages and the service worker tell each other. */
export type FromPage = {
  /**
   * "started" once a page has loaded, "waiting" to the service worker of the next version, and "move"
   * when the person has agreed to it.
   */
  type: "started" | "waiting" | "move";
  /** The version of the page. */
  version: string | undefined;
};
export type ToPage = "offer" | "reload";

/** Written into the page by `scripts/build.ts`. */
const { version } = document.documentElement.dataset;

function tell(worker: ServiceWorker | null, type: FromPage["type"]) {
  worker?.postMessage({ type, version } satisfies FromPage);
}

/**
 * Starts what `service-worker.ts` does, and offers a new version of the app when there is one. Call it
 * when messages can be shown, or the offer gets lost.
 */
export function startServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  const container = navigator.serviceWorker;
  void container
    .register("/service-worker.js", { updateViaCache: "none" })
    .then((registration) => {
      container.addEventListener("message", ({ data }) => {
        if (data === "reload") location.reload();
        if (data === "offer") offer(registration);
      });
      const check = () => {
        // Without an active version, the waiting one is the first.
        if (registration.active) tell(registration.waiting, "waiting");
      };
      const follow = () =>
        registration.installing?.addEventListener("statechange", check);
      registration.addEventListener("updatefound", follow);
      follow();
      check();
      const started = () => {
        tell(registration.waiting, "started");
        tell(registration.active, "started");
      };
      // By now the page has everything it needs, so the service worker of the version before can go.
      setTimeout(started, 5000);
      container.addEventListener("controllerchange", started);
      // An installed app can stay open for weeks.
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") {
          registration.update().catch(() => {});
        }
      });
    })
    .catch(() => {
      // The app works without it, for example in a private window.
    });
}

function offer(registration: ServiceWorkerRegistration) {
  function move() {
    // Read again, because an even newer version may have taken the place of the one that was offered.
    const { waiting } = registration;
    // It takes over by itself when no page uses the old one, and this page may be past both.
    if (!waiting) return location.reload();
    tell(waiting, "move");
    // The browser can stop the service worker before it has done its work.
    setTimeout(move, 3000);
  }
  toast.add({
    id: "new-version",
    title: "A new version is ready",
    timeout: 0,
    actionProps: { children: "Reload", onClick: move },
  });
}

const reloadedKey = "reloaded-for-part";

/**
 * Loads a part of the app that wasn't needed at first. It can fail because an update has removed the
 * file, or because a phone changed networks. Chromium can remember a failed file for as long as the page
 * is open, so asking again isn't enough, and only a reload helps in both cases.
 */
export async function loadPart<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if (!(await isReachable())) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      // A reload would replace the page by the browser's own error.
      if (!(await isReachable())) throw error;
    }
    // If the last reload didn't help, another one won't either.
    const last = Number(sessionStorage.getItem(reloadedKey));
    if (Math.abs(Date.now() - last) < 10_000) throw error;
    sessionStorage.setItem(reloadedKey, String(Date.now()));
    location.reload();
    return new Promise(() => {});
  }
}

async function isReachable(): Promise<boolean> {
  try {
    return (await fetch("/", { cache: "no-store" })).ok;
  } catch {
    return false;
  }
}
