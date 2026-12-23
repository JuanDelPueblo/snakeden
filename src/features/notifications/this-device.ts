/** Turning notifications on and off in this browser. */
import { useEffect, useState } from "react";
import { Problem } from "@/core/drivers.ts";
import { load, send } from "@/web/api.ts";
import { recall, remember } from "@/web/storage.ts";
import { forgetId, keepId } from "./kept-id.ts";
import { deviceId, type NewDevice, type PushDevice } from "./shared.ts";

export type Ability =
  | "possible"
  /** The person or the browser said no, and only the browser's settings can change that. */
  | "blocked"
  /** Browsers allow notifications only on encrypted pages. */
  | "insecure"
  | "unsupported";

function readAbility(): Ability {
  if (!isSecureContext) return "insecure";
  if (
    !("serviceWorker" in navigator) ||
    !("PushManager" in window) ||
    !("Notification" in window)
  ) {
    return "unsupported";
  }
  return Notification.permission === "denied" ? "blocked" : "possible";
}

/** Follows the permission, so that the page changes as soon as the person has allowed it. */
export function useAbility(): Ability {
  const [ability, setAbility] = useState(readAbility);
  useEffect(() => {
    const update = () => setAbility(readAbility());
    // The permission is often changed in another window, and not every browser tells about it.
    addEventListener("focus", update);
    let status: PermissionStatus | undefined;
    navigator.permissions
      ?.query({ name: "notifications" })
      .then((found) => {
        status = found;
        found.addEventListener("change", update);
      })
      .catch(() => {});
    return () => {
      removeEventListener("focus", update);
      status?.removeEventListener("change", update);
    };
  }, []);
  return ability;
}

async function readSubscription(): Promise<PushSubscription | undefined> {
  if (readAbility() !== "possible") return undefined;
  const registration = await navigator.serviceWorker.getRegistration();
  return (await registration?.pushManager.getSubscription()) ?? undefined;
}

/** The last id that this browser had, because a browser can forget its subscription when that ends. */
const storageKey = "push-device";
export const readLastId = () => recall(storageKey);

/** The id that this browser has in the list of devices, if it could be in there. */
export async function readOwnId(): Promise<string | undefined> {
  const subscription = await readSubscription();
  if (!subscription) return undefined;
  const id = await deviceId(subscription.endpoint);
  await rememberId(id);
  return id;
}

async function rememberId(id: string): Promise<void> {
  remember(storageKey, id);
  // Without it, notifications work until the browser changes the subscription.
  await keepId(id).catch(() => {});
}

/**
 * Asks for the permission if needed, and adds this browser to the list. Call it right after a tap,
 * because browsers ignore the question otherwise. Returns undefined when the person said no.
 */
export async function turnOn(): Promise<PushDevice | undefined> {
  if ((await Notification.requestPermission()) !== "granted") return undefined;
  const { key } = await load<{ key: string }>("/api/notifications/key");
  const replaces = readLastId();
  const subscription = await subscribe(key);
  const path = "/api/notifications/devices";
  const device = await send<PushDevice>(path, {
    subscription: subscription.toJSON(),
    replaces,
  } satisfies NewDevice);
  await rememberId(device.id);
  // It keeps the switch that it had before, which may have been off.
  if (device.push) return device;
  return send<PushDevice>(`${path}/change`, { id: device.id, push: true });
}

/**
 * Subscribes again when the den has another key than the one that this browser knows, and tells the den
 * about a subscription that it may have missed. It asks nobody, because the person has agreed before.
 */
export async function keepSubscribed(): Promise<void> {
  const before = await readSubscription();
  if (!before) return;
  const { key } = await load<{ key: string }>("/api/notifications/key");
  const replaces = readLastId() ?? (await deviceId(before.endpoint));
  const known = before.options.applicationServerKey;
  const isRight = !known || toText(known) === key;
  if (isRight && (await deviceId(before.endpoint)) === replaces) return;
  const subscription = isRight ? before : await subscribe(key);
  const device = await send<PushDevice>("/api/notifications/devices", {
    ...{ subscription: subscription.toJSON(), replaces, isRenewal: true },
  } satisfies NewDevice);
  await rememberId(device.id);
}

const toText = (bytes: ArrayBuffer) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes)))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");

async function subscribe(key: string): Promise<PushSubscription> {
  const { pushManager } = await navigator.serviceWorker.ready;
  const options = { userVisibleOnly: true, applicationServerKey: key };
  try {
    // Only a browser that gets nothing asks for one, so an old one has ended or is for another key.
    await (await pushManager.getSubscription())?.unsubscribe();
    return await pushManager.subscribe(options);
  } catch {
    throw new Problem(
      "This browser couldn't turn on notifications. Check your connection and try again.",
      0,
    );
  }
}

/** Stops the messages in the browser itself. Taking it out of the list is a separate step. */
export async function forgetSubscription(): Promise<void> {
  remember(storageKey);
  await forgetId().catch(() => {});
  await (await readSubscription())?.unsubscribe();
}

/** Takes what the den has said here off the screen, or whoever has this device next could read it. */
async function closeNotifications(): Promise<void> {
  const registration = await navigator.serviceWorker?.getRegistration();
  for (const shown of (await registration?.getNotifications()) ?? []) {
    shown.close();
  }
}

/**
 * Takes this browser out of the list before a log-out, which doesn't stop notifications by itself. It
 * never fails, because a person must be able to log out in any case. It returns whether it worked.
 */
export async function leaveDevices(): Promise<boolean> {
  try {
    const id = (await readOwnId()) ?? readLastId();
    if (id !== undefined) {
      await send("/api/notifications/devices/remove", { id });
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * The part of a log-out that happens in the browser. It comes after the den has agreed, because without
 * a connection the person stays logged in and still wants the notifications. It returns what is left to
 * do, in words.
 */
export async function clearNotifications(
  hasLeft: boolean,
): Promise<string | undefined> {
  try {
    // What is on screen has to go in any case.
    await forgetSubscription().finally(closeNotifications);
    return undefined;
  } catch {
    return hasLeft
      ? undefined
      : "This device may still get notifications. Remove it in Settings on another device.";
  }
}

/** What to do about a blocked permission. Every browser hides it somewhere else. */
export function unblockHelp(): string {
  const agent = navigator.userAgent;
  const isInstalled = matchMedia("(display-mode: standalone)").matches;
  if (/Android/.test(agent)) {
    return isInstalled
      ? "Hold the SnakeDen icon on your home screen, open the app info and allow notifications."
      : "Tap the icon left of the address, open the permissions and allow notifications.";
  }
  if (/Firefox/.test(agent)) {
    return "Select the crossed-out bell next to the address and remove the block.";
  }
  return isInstalled
    ? "Open the menu at the top of this window, open the app info and allow notifications."
    : "Select the icon left of the address and allow notifications.";
}
