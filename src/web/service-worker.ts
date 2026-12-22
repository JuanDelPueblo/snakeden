/**
 * Keeps the app itself on the device, so that it opens at once and without a connection. It never
 * touches /api: the last known state is kept by `live.ts`.
 *
 * Every version of the app has its own cache with the page and all its files. A page always gets its
 * files from the version that it came from, until the person moves to the next one. That way no page
 * ever asks for a script that an update has removed.
 */

import { listenForPush } from "@/features/notifications/push-worker.ts";

type Extendable = { waitUntil: (work: Promise<unknown>) => void };
type Fetching = Extendable & {
  request: Request;
  respondWith: (response: Promise<Response>) => void;
};
type WorkerEvents = {
  install: Extendable;
  activate: Extendable;
  fetch: Fetching;
  message: { data: unknown };
};

/** TypeScript can't load its types for pages and for service workers at the same time. */
const worker = globalThis as unknown as {
  skipWaiting: () => Promise<void>;
  clients: { claim: () => Promise<void> };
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

worker.addEventListener("install", (event) => {
  event.waitUntil(install());
});

worker.addEventListener("activate", (event) => {
  event.waitUntil(activate());
});

worker.addEventListener("message", ({ data }) => {
  if (data === "activate") void worker.skipWaiting();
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
  const names = await caches.keys();
  await Promise.all(
    names
      .filter((name) => name.startsWith(prefix) && name !== cacheName)
      .map((name) => caches.delete(name)),
  );
  await worker.clients.claim();
}

async function answer(request: Request, key: string): Promise<Response> {
  const cache = await caches.open(cacheName);
  return (await cache.match(key)) ?? fetch(request);
}
