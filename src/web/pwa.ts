/** Installing the app, and moving to a new version of it. */
import { useSyncExternalStore } from "react";
import { toast } from "@/web/components/ui/toast.tsx";
import { onServedVersion, readDen, subscribe } from "@/web/live.ts";
import { reloadOnce } from "@/web/reload.ts";
import { versionWatch } from "@/web/version-watch.ts";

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
  const look = versionWatch(version, register(), {
    askWaiting: (worker) => tell(worker, "waiting"),
    // The page isn't kept, so loading it again is enough.
    offerReload: () => offer(() => location.reload()),
  });
  // Otherwise a page that stays open learns nothing about an update of the den.
  onServedVersion((served) => void look(served));
}

/** Nothing where the browser keeps no app, for example in a private window. */
async function register(): Promise<ServiceWorkerRegistration | undefined> {
  if (!("serviceWorker" in navigator)) return;
  const container = navigator.serviceWorker;
  try {
    const registration = await container.register("/service-worker.js", {
      updateViaCache: "none",
    });
    // Tests that block service workers get nothing here.
    if (!registration) return;
    follow(container, registration);
    return registration;
  } catch {
    // The app works without it.
    return;
  }
}

function follow(
  container: ServiceWorkerContainer,
  registration: ServiceWorkerRegistration,
) {
  container.addEventListener("message", ({ data }) => {
    if (data === "reload") {
      // The service worker did its work. Someone who stays for what isn't saved is asked only once.
      clearTimeout(nextTry);
      location.reload();
    }
    if (data === "offer") offer(() => move(registration));
  });
  const check = () => {
    // Without an active version, the waiting one is the first.
    if (registration.active) tell(registration.waiting, "waiting");
  };
  const followNext = () =>
    registration.installing?.addEventListener("statechange", check);
  registration.addEventListener("updatefound", followNext);
  followNext();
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
}

let nextTry: ReturnType<typeof setTimeout> | undefined;

/** Brings every window to the version that waits. */
function move(registration: ServiceWorkerRegistration) {
  // Read again, because an even newer version may have taken the place of the one that was offered.
  const { waiting } = registration;
  // It takes over by itself when no page uses the old one, and this page may be past both.
  if (!waiting) return location.reload();
  tell(waiting, "move");
  // The browser can stop the service worker before it has done its work.
  clearTimeout(nextTry);
  nextTry = setTimeout(() => move(registration), 3000);
}

function offer(reload: () => void) {
  toast.add({
    id: "new-version",
    title: "A new version is ready",
    timeout: 0,
    actionProps: { children: "Reload app", onClick: reload },
  });
}

/**
 * Loads a part of the app that wasn't needed at first. It can fail because an update has removed the
 * file, or because a phone changed networks. Chromium can remember a failed file for as long as the page
 * is open, so asking again isn't enough, and only a reload helps in both cases.
 */
export async function loadPart<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if (!(await reloadOnce())) throw error;
    return new Promise(() => {});
  }
}
