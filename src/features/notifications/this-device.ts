/** Turning notifications on and off in this browser. */
import { useEffect, useState } from "react";
import { Problem } from "@/core/drivers.ts";
import { load, send } from "@/web/api.ts";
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

/** The id that this browser has in the list of devices, if it could be in there. */
export async function readOwnId(): Promise<string | undefined> {
  const subscription = await readSubscription();
  return subscription && deviceId(subscription.endpoint);
}

/**
 * Asks for the permission if needed, and adds this browser to the list. Call it right after a tap,
 * because browsers ignore the question otherwise. Returns undefined when the person said no.
 */
export async function turnOn(): Promise<PushDevice | undefined> {
  if ((await Notification.requestPermission()) !== "granted") return undefined;
  const { key } = await load<{ key: string }>("/api/notifications/key");
  const subscription = await subscribe(key);
  const device: NewDevice = { subscription: subscription.toJSON() };
  return send<PushDevice>("/api/notifications/devices", device);
}

async function subscribe(key: string): Promise<PushSubscription> {
  const { pushManager } = await navigator.serviceWorker.ready;
  const options = { userVisibleOnly: true, applicationServerKey: key };
  try {
    // One that was made for another key, for example before the den was set up again, is useless.
    const old = await pushManager.getSubscription();
    if (old && !isFor(old, key)) await old.unsubscribe();
    return await pushManager.subscribe(options);
  } catch {
    throw new Problem(
      "This browser couldn't turn on notifications. Check your connection and that its settings allow push messages, then try again.",
      0,
    );
  }
}

function isFor({ options }: PushSubscription, key: string): boolean {
  if (!options.applicationServerKey) return false;
  const bytes = new Uint8Array(options.applicationServerKey);
  return (
    btoa(String.fromCharCode(...bytes))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replaceAll("=", "") === key
  );
}

/** Stops the messages in the browser itself. Taking it out of the list is a separate step. */
export async function forgetSubscription(): Promise<void> {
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
 * Takes this browser out of the list before a log-out, which doesn't stop notifications by itself.
 * It never fails, because a person must be able to log out in any case. It returns what is left to
 * do, in words.
 */
export async function leaveDevices(): Promise<string | undefined> {
  try {
    await closeNotifications();
    const id = await readOwnId();
    if (id === undefined) return undefined;
    // The browser stops first, because that works without a connection.
    await forgetSubscription();
    await send("/api/notifications/devices/remove", { id });
    return undefined;
  } catch {
    return "This device may still be in the list of devices. Remove it in Settings on another one.";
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
