/**
 * Keeps the app itself on the device, so that it opens at once and without a connection. It never
 * touches /api: the last known state is kept by `live.ts`.
 *
 * Every version of the app has its own cache with the page and all its files. A page always gets its
 * files from the version that it came from, until the person moves to the next one.
 *
 * Taking over from the version before can take the browser minutes, because it waits for a moment
 * when the old service worker has nothing to do. It then ends that one at once, even if a file is
 * still on its way to a page. So pages don't wait for it: from the moment the person agrees, the old
 * service worker hands out the new page, and it only has to go once that page has loaded.
 */

import { listenForPush } from "@/features/notifications/push-worker.ts";
import type { FromPage, ToPage } from "./pwa.ts";

type Extendable = { waitUntil: (work: Promise<unknown>) => void };
type Fetching = Extendable & {
  request: Request;
  respondWith: (response: Promise<Response>) => void;
};
type WorkerEvents = {
  install: Extendable;
  activate: Extendable;
  fetch: Fetching;
  message: Extendable & { data: FromPage | "activate"; source: Window };
};
type Window = { postMessage: (message: ToPage) => void };

/** TypeScript can't load its types for pages and for service workers at the same time. */
const worker = globalThis as unknown as {
  skipWaiting: () => Promise<void>;
  clients: {
    claim: () => Promise<void>;
    matchAll: (options: object) => Promise<Window[]>;
  };
  registration: ServiceWorkerRegistration;
  addEventListener: <K extends keyof WorkerEvents>(
    type: K,
    listener: (event: WorkerEvents[K]) => void,
  ) => void;
};

/** Filled in by `scripts/build.ts`. Missing while developing, when nothing is kept. */
declare const APP: { version: string; files: string[] } | undefined;

const app = typeof APP === "undefined" ? undefined : APP;
const prefix = "app-";
const cacheName = prefix + app?.version;
/** Holds the page of the version that the person agreed to, until its service worker takes over. */
const agreed = "agreed";

worker.addEventListener("install", (event) => {
  event.waitUntil(install());
});

worker.addEventListener("activate", (event) => {
  event.waitUntil(activate());
});

worker.addEventListener("message", (event) => {
  const { data } = event;
  // The first versions of the page say this, and reload when this service worker takes over.
  if (data === "activate") return void worker.skipWaiting();
  const isSame = data.version === app?.version;
  if (data.type === "move") event.waitUntil(move());
  if (data.type === "waiting" && !isSame) event.source.postMessage("offer");
  if (data.type === "started" && isSame) {
    void worker.skipWaiting();
    event.waitUntil(removeOthers());
  }
});

worker.addEventListener("fetch", (event) => {
  const { request } = event;
  const { origin, pathname } = new URL(request.url);
  if (
    !app ||
    request.method !== "GET" ||
    origin !== location.origin ||
    pathname.startsWith("/api/")
  ) {
    return;
  }
  const key = request.mode === "navigate" ? "/" : pathname;
  event.respondWith(answer(request, key));
});

listenForPush();

async function install() {
  if (!app) return;
  const cache = await caches.open(cacheName);
  await cache.addAll(
    app.files.map((file) => new Request(file, { cache: "reload" })),
  );
}

async function activate() {
  await caches.delete(agreed);
  await worker.clients.claim();
}

/** Brings every open page to this version. */
async function move() {
  const page = await caches.match("/", { cacheName });
  if (page) await (await caches.open(agreed)).put("/", page);
  const windows = await worker.clients.matchAll({
    type: "window",
    includeUncontrolled: true,
  });
  for (const window of windows) window.postMessage("reload");
}

/**
 * Only once a page of this version runs, because a page of the version before may still have been
 * loading until then.
 */
async function removeOthers() {
  const names = await caches.keys();
  // One of them belongs to the next version. If it arrives later, it isn't among these names.
  if (worker.registration.installing || worker.registration.waiting) return;
  await Promise.all(
    names
      .filter((name) => name.startsWith(prefix) && name !== cacheName)
      .map((name) => caches.delete(name)),
  );
}

async function answer(request: Request, key: string): Promise<Response> {
  return (await find(key).catch(() => undefined)) ?? fetch(request);
}

async function find(key: string): Promise<Response | undefined> {
  if (key === "/") {
    return (
      (await caches.match(key, { cacheName: agreed })) ??
      (await caches.match(key, { cacheName }))
    );
  }
  // The name of a file contains a hash of its content, so any version's copy is right.
  return caches.match(key);
}
