/**
 * The id of this browser in the list of devices, where the service worker finds it. Some browsers
 * replace a subscription without saying which one it was, and a worker can't read the local storage.
 */
const cacheName = "push-device";
const path = "/push-device";

export async function keepId(id: string): Promise<void> {
  const cache = await caches.open(cacheName);
  await cache.put(path, new Response(id));
}

export async function readKeptId(): Promise<string | undefined> {
  const response = await caches.match(path, { cacheName });
  return response?.text();
}

export async function forgetId(): Promise<void> {
  await caches.delete(cacheName);
}
