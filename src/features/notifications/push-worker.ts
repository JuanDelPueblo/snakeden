/**
 * What the service worker does with notifications. It works on its own: when the den can't be
 * reached, a tap still opens the app, which the browser keeps on the device.
 */
import { keepId, readKeptId } from "./kept-id.ts";
import type { NewDevice, PushMessage } from "./shared.ts";
import { deviceId } from "./shared.ts";

type Extendable = { waitUntil: (work: Promise<unknown>) => void };
type ShownNotification = { data?: Partial<PushMessage>; close: () => void };
type Window = {
  url: string;
  focused: boolean;
  focus: () => Promise<Window>;
  navigate: (url: string) => Promise<Window | null>;
};
type WorkerEvents = {
  push: Extendable & { data: { json: () => unknown } | null };
  notificationclick: Extendable & {
    /** Empty for a tap on the notification itself. */
    action: string;
    notification: ShownNotification;
  };
  pushsubscriptionchange: Extendable & {
    oldSubscription?: PushSubscription | null;
    newSubscription?: PushSubscription | null;
  };
};

/** TypeScript can't load its types for pages and for service workers at the same time. */
const worker = globalThis as unknown as {
  registration: ServiceWorkerRegistration;
  clients: {
    matchAll: (options: object) => Promise<Window[]>;
    openWindow: (url: string) => Promise<unknown>;
  };
  addEventListener: <K extends keyof WorkerEvents>(
    type: K,
    listener: (event: WorkerEvents[K]) => void,
  ) => void;
};

/** Call this while the service worker starts. Browsers ignore listeners that come later. */
export function listenForPush(): void {
  worker.addEventListener("push", (event) => {
    event.waitUntil(receive(read(event.data)));
  });
  worker.addEventListener("notificationclick", (event) => {
    event.waitUntil(open(event.notification, event.action));
  });
  worker.addEventListener("pushsubscriptionchange", (event) => {
    event.waitUntil(
      renew(event.oldSubscription ?? undefined, event.newSubscription),
    );
  });
}

function read(data: WorkerEvents["push"]["data"]): Partial<PushMessage> {
  try {
    return Object(data?.json());
  } catch {
    return {};
  }
}

async function receive(message: Partial<PushMessage>): Promise<void> {
  if (!message.hasNewKey) return await show(message);
  // It fails when the login has ended. Then the app does it after the next one.
  const isRenewed = await takeNewKey().catch(() => false);
  await show(
    isRenewed
      ? { ...message, title: "Notifications have a new key", body: undefined }
      : message,
  );
}

async function takeNewKey(): Promise<boolean> {
  // Without a key, the browser keeps what it has.
  const key = await readKey();
  const before = await worker.registration.pushManager.getSubscription();
  if (!before) return false;
  await before.unsubscribe();
  await renew(before, null, key);
  return true;
}

/** Browsers withdraw the permission from a site that receives a push and shows nothing. */
async function show(message: Partial<PushMessage>): Promise<void> {
  const { quiet = false, links = [], unread } = message;
  const options = {
    body: message.body,
    tag: message.tag,
    timestamp: message.at,
    icon: message.icon ?? "/icons/icon-192.png",
    // Android shows only the shape of this one, in the status bar.
    badge: "/icons/badge-96.png",
    silent: quiet,
    // Without this, a change to a notification on screen makes no sound. It needs a tag.
    renotify: !quiet && message.tag !== undefined,
    // On a computer, the others leave the screen after a few seconds.
    requireInteraction: message.level === "critical" && !quiet,
    actions: links.map(({ label }, index) => ({
      action: String(index),
      title: label,
    })),
    data: message,
  };
  await worker.registration.showNotification(
    message.title ?? "New notification",
    options,
  );
  if (unread !== undefined) await showUnread(unread);
}

/** The number on the icon of the installed app. */
async function showUnread(unread: number): Promise<void> {
  try {
    if (unread > 0) await navigator.setAppBadge(unread);
    else await navigator.clearAppBadge();
  } catch {
    // Not every browser has it.
  }
}

async function open(
  notification: ShownNotification,
  action: string,
): Promise<void> {
  notification.close();
  const { id, open = "/", links } = notification.data ?? {};
  const address = action === "" ? open : (links?.[Number(action)]?.url ?? open);
  // Opening comes first, because the browser allows it only right after the tap.
  await openAddress(new URL(address, location.origin));
  if (id !== undefined) {
    await post("/api/notifications/read", { ids: [id] }).catch(() => {
      // Without the den it stays unread.
    });
  }
}

async function openAddress({ href, origin }: URL): Promise<void> {
  // A tap allows either one focus or one new window. So this must not try a window that can't be
  // sent to another page, such as one that opened before this worker was there. The browser leaves
  // those out of this list.
  const windows =
    origin === location.origin
      ? await worker.clients.matchAll({ type: "window" })
      : [];
  const window =
    windows.find(({ url }) => url === href) ??
    windows.find(({ focused }) => focused) ??
    windows[0];
  if (!window) {
    await worker.clients.openWindow(href);
    return;
  }
  await window.focus();
  if (window.url !== href) await window.navigate(href);
}

/** The browser replaced the subscription, so the den has to learn the new one. */
async function renew(
  before: PushSubscription | undefined,
  after: PushSubscription | null | undefined,
  key?: string,
): Promise<void> {
  const subscription =
    after ??
    (await worker.registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey:
        key ?? before?.options.applicationServerKey ?? (await readKey()),
    }));
  const device: NewDevice = {
    subscription: subscription.toJSON(),
    // The den may never have heard of the one before, if it couldn't be reached at that time.
    replaces:
      (await readKeptId().catch(() => undefined)) ??
      (before && (await deviceId(before.endpoint))),
    isRenewal: true,
  };
  await post("/api/notifications/devices", device);
  await keepId(await deviceId(subscription.endpoint));
}

async function readKey(): Promise<string> {
  const path = "/api/notifications/key";
  const response = await fetch(path);
  if (!response.ok) throw new Error(`${path} answered ${response.status}.`);
  return ((await response.json()) as { key: string }).key;
}

async function post(path: string, body: unknown): Promise<void> {
  const response = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}.`);
}
