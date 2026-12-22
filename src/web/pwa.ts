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

/** Starts what `service-worker.ts` does, and offers a new version of the app when there is one. */
export function startServiceWorker() {
  if (!("serviceWorker" in navigator)) return;
  let hadVersion = navigator.serviceWorker.controller !== null;
  let reloading = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    // The first visit also gets a controller, but it already runs the newest version.
    if (!hadVersion) {
      hadVersion = true;
      return;
    }
    if (reloading) return;
    reloading = true;
    location.reload();
  });

  void navigator.serviceWorker
    .register("/service-worker.js", { updateViaCache: "none" })
    .then((registration) => {
      if (registration.waiting && hadVersion) offer(registration.waiting);
      registration.addEventListener("updatefound", () => {
        const next = registration.installing;
        next?.addEventListener("statechange", () => {
          if (next.state === "installed" && hadVersion) offer(next);
        });
      });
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

function offer(next: ServiceWorker) {
  toast.add({
    id: "new-version",
    title: "A new version is ready",
    timeout: 0,
    actionProps: {
      children: "Reload",
      onClick: () => next.postMessage("activate"),
    },
  });
}
