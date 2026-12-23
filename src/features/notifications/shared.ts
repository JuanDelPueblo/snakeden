/** What the server, the screens and the service worker say to each other about notifications. */
import type { Level, Link } from "../../core/types.ts";

/** One entry of the inbox. */
export type Notification = {
  id: number;
  /** The id of a `NotificationSource`. */
  source: string;
  level: Level;
  title: string;
  text?: string;
  /** When it happened or was last updated, as an ISO date. */
  at: string;
  read: boolean;
  /** Set when the problem is over, as an ISO date. */
  resolvedAt?: string;
  /** The machine that it is about. */
  machineId?: string;
  /** The app that it is about. */
  appId?: string;
  /** The alert that it is about, whose place in the app is known while it lasts. */
  alertId?: string;
  /** What the sender of a message wants a tap to open. */
  url?: string;
  /** More things to open, as the sender named them. */
  links?: Link[];
  attachment?: Link;
  tags?: string[];
  /** A full address of an image. */
  icon?: string;
};

/** Newest first. Without `next` there are no older ones. */
export type NotificationPage = {
  notifications: Notification[];
  /** Goes into `before` to get the next page. */
  next?: string;
};

/**
 * Where notifications come from: "critical", "alerts", "machines", "operations", "automations" or
 * "topic:<name>".
 * An alert moves from "alerts" to "critical" when it gets worse.
 */
export type NotificationSource = {
  id: string;
  name: string;
  /** Whether it reaches the devices, or only the inbox. */
  push: boolean;
};

/** What Settings shows about the messages of other apps. */
export type TopicSettings = {
  /** False when the den has no system for them. */
  isSetUp: boolean;
  /** Where apps send their messages, as the den reaches it. */
  address?: string;
  /** Set while the system doesn't answer. */
  problem?: string;
  topics: Topic[];
};

export type Topic = {
  name: string;
  /** When the newest message came, as an ISO date. */
  lastAt?: string;
  /** Why it's left out at the moment, and what to do. */
  problem?: string;
};

/** A browser that receives notifications. */
export type PushDevice = {
  /** What `deviceId` makes from the subscription, so a browser can find itself in the list. */
  id: string;
  /** For example "Chrome on Android". */
  name: string;
  /** Whether notifications reach it, or only the inbox. */
  push: boolean;
  /** ISO date */
  addedAt: string;
  /** Set when the last notification didn't reach it. */
  problem?: string;
  /** Set when its browser gave the subscription up. Only that browser can turn them on again. */
  ended?: true;
};

export type NewDevice = {
  /** `subscription.toJSON()` */
  subscription: PushSubscriptionJSON;
  /** Without a name, the den makes one from the browser and the system. */
  name?: string;
  /** The id of the device that this subscription continues. */
  replaces?: string;
  /** The browser changed the subscription by itself. That doesn't add a device that was removed. */
  isRenewal?: true;
};

/** What travels to a device, encrypted. */
export type PushMessage = {
  title: string;
  body?: string;
  level: Level;
  /** When it happened, in milliseconds. */
  at: number;
  /** A notification with the same tag replaces the one on screen. */
  tag: string;
  /** Changes the notification without a sound. */
  quiet: boolean;
  /** The page of the app, or the web address, that a tap opens. */
  open: string;
  links?: Link[];
  icon?: string;
  /** The entry to mark as read when the person taps. A test message has none. */
  id?: number;
  unread: number;
  /** The browser has to subscribe again, with the key that the den has now. */
  hasNewKey?: true;
};

/** The page that shows one entry of the inbox. */
export const notificationPath = (id: number) => `/notifications/${id}`;

export async function deviceId(endpoint: string): Promise<string> {
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(endpoint),
  );
  return Array.from(new Uint8Array(hash, 0, 16), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/** The one problem that can't go through the inbox, because the inbox is on that disk. */
export const fullDisk = {
  title: "SnakeDen's disk is full",
  /** The only notification with a second line, because nobody could know why the others stay away. */
  text: "No other notifications arrive until there's space again.",
};

/** After a change of the login, which is how a person ends what somebody may have stolen. */
export const lostHome = {
  title: "The home den has to be added again",
  text: "The password or the session key of this den has changed, so the home den is closed. Add it again on the page of its machine.",
};
