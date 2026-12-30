/**
 * The state that every screen shows. One event stream fills it, and the last known state stays in
 * the browser, so that the app opens at once and also without a connection.
 */
import { useState, useSyncExternalStore } from "react";
import type {
  DenState,
  MachineLoad,
  Operation,
  StateMessage,
} from "@/core/types.ts";
import { toast } from "@/web/components/ui/toast.tsx";
import { remember } from "@/web/storage.ts";

export type Live = {
  /** "unknown" until the den has answered for the first time. */
  session: "unknown" | "in" | "out";
  /** Whether it ended by itself, which the login should explain. */
  isExpired: boolean;
  /** Whether the stream is open now. */
  connected: boolean;
  /** Whether the streams open and break again, one after the other. */
  isDropping: boolean;
  /** Goes up when what a screen loads by itself is worth loading again. See `useLoadRound`. */
  loadRound: number;
  /** When the den last said anything. What is on screen is at least as new as this. */
  heardAt: number | undefined;
};

const storageKey = "den";
/** The den says something at least every 20 seconds, so a longer silence means that the line is dead. */
export const silenceMs = 45_000;
const longestWaitMs = 30_000;
/** After a break, a connection is only back once it has lasted this long. */
export const steadyMs = 10_000;
/** This many short connections in a row aren't a restart or a change of the network anymore. */
const mostShort = 3;
/** How long the page may stay empty while nobody knows whether to show the login. */
const emptyMs = 5000;

const stored = readStored();
let live: Live = {
  session: stored ? "in" : "unknown",
  isExpired: false,
  connected: false,
  isDropping: false,
  loadRound: 0,
  heardAt: stored?.at,
};
/** What the den sent, and what screens see of it. */
let sent: Partial<DenState> = stored?.state ?? {};
let shown: Partial<DenState> = sent;
/** The lists that had something in them since the stream was opened. When one gets empty, all is gone. */
const filled = new Set<string>();

let stream: EventSource | undefined;
let retry: ReturnType<typeof setTimeout> | undefined;
let failures = 0;
/** When the stream that is open now opened, and what waits for it to last. */
let openedAt: number | undefined;
let steady: ReturnType<typeof setTimeout> | undefined;
/** How many streams in a row have broken soon after they opened. */
let shortOnes = 0;
/** The last sign of life from the stream, or the moment of trying to open it. */
let aliveAt = 0;

const listeners = new Set<() => void>();
/** The version of the web app that the den serves, once it has said so. */
let servedVersion: string | undefined;
let hearServed: ((version: string) => void) | undefined;

/** Hears it each time that a stream opens, and at once when one has opened already. */
export function onServedVersion(listener: (version: string) => void): void {
  hearServed = listener;
  if (servedVersion) listener(servedVersion);
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** One key of the live state. It is undefined until the den knows it, which is when to show a skeleton. */
export function useDen<K extends keyof DenState>(
  key: K,
): DenState[K] | undefined {
  return useSyncExternalStore(subscribe, () => shown[key]);
}

/** How busy a machine is. Ask for it only where it is shown, because it changes every few seconds. */
export function useLoad(machineId: string): MachineLoad | undefined {
  return useSyncExternalStore(subscribe, () =>
    shown.loads?.find((load) => load.machineId === machineId),
  );
}

/** Ask for `heardAt` only where it is shown, because it changes with every message. */
export function useLive<K extends keyof Live>(key: K): Live[K] {
  return useSyncExternalStore(subscribe, () => live[key]);
}

export function readLive(): Live {
  return live;
}

/**
 * For what a screen loads by itself: load when this changes, unless it is 0. It changes when the
 * connection is back, and not when it breaks, which would call off a request that is on its way.
 */
export function useLoadRound(): number {
  const round = useLive("loadRound");
  const connected = useLive("connected");
  const isDropping = useLive("isDropping");
  // While the stream keeps breaking, a single request can still get through.
  const canLoad = connected || isDropping;
  const [asked, setAsked] = useState(canLoad ? round : 0);
  if (canLoad && asked !== round) setAsked(round);
  return asked;
}

/** The change that is being made to an app, VM, automation or config source right now, if any. */
export function useRunningOperation(targetId: string): Operation | undefined {
  return useSyncExternalStore(subscribe, () =>
    shown.operations?.find(
      ({ status, target }) => status === "running" && target.id === targetId,
    ),
  );
}

export function readDen(): Partial<DenState> {
  return shown;
}

/** Opens the stream now, whether or not one is open or about to be tried again. */
export function connect() {
  clearTimeout(retry);
  stream?.close();
  forgetOpening();
  if (live.connected) update({ connected: false });
  const current = new EventSource("/api/events");
  stream = current;
  // It may be another den by now, which has just started.
  filled.clear();
  aliveAt = Date.now();

  current.addEventListener("open", heard);
  current.addEventListener("heartbeat", heard);
  current.addEventListener("app", (event: MessageEvent<string>) => {
    servedVersion = (JSON.parse(event.data) as { version: string }).version;
    hearServed?.(servedVersion);
  });
  current.addEventListener("state", (event: MessageEvent<string>) => {
    receive(JSON.parse(event.data) as StateMessage);
  });
  // The browser's own retry has no backoff and gives up on some errors, so `lose` does it.
  current.addEventListener("error", () => {
    if (stream === current) void lose();
  });
}

/** Forgets everything about the den on this device and shows the login. */
export function endSession(isExpired = false) {
  // Several requests can find out, and the first one knows why.
  if (live.session === "out") return;
  clearTimeout(retry);
  stream?.close();
  stream = undefined;
  forgetOpening();
  failures = 0;
  shortOnes = 0;
  sent = {};
  shown = sent;
  // Other tabs only hear of a change, and there may be nothing stored yet.
  remember(storageKey, "");
  remember(storageKey);
  toast.close();
  update({
    ...{ session: "out", isExpired, connected: false, isDropping: false },
    heardAt: undefined,
  });
}

function heard() {
  aliveAt = Date.now();
  if (openedAt === undefined) {
    openedAt = aliveAt;
    steady = setTimeout(lasted, steadyMs);
  }
  const isBack = !live.connected && !live.isDropping;
  update({
    ...{ session: "in", connected: true, heardAt: aliveAt },
    ...(isBack && { loadRound: live.loadRound + 1 }),
  });
}

/** Only now does the next try come soon again, and is a break a single one again. */
function lasted() {
  failures = 0;
  shortOnes = 0;
  if (live.isDropping) {
    update({ isDropping: false, loadRound: live.loadRound + 1 });
  }
}

function forgetOpening() {
  clearTimeout(steady);
  openedAt = undefined;
}

function receive(message: StateMessage) {
  const change = wholeLists(message, sent);
  sent = { ...sent, ...keepSame(change, sent) };
  shown = keepKnown(sent, shown, filled);
  for (const [key, value] of Object.entries(change)) {
    if (Array.isArray(value) && value.length > 0) filled.add(key);
  }
  heard();
  storeSoon();
}

/** Puts the machines that have changed into the lists that were there. */
export function wholeLists(
  { changed = {}, ...change }: StateMessage,
  before: Partial<DenState>,
): Partial<DenState> {
  const whole = { ...change };
  for (const key of Object.keys(changed) as (keyof typeof changed)[]) {
    const list: { machineId: string }[] = before[key] ?? [];
    const next = new Map<string, { machineId: string }>(
      changed[key]!.map((one) => [one.machineId, one]),
    );
    const now = list.map((one) => next.get(one.machineId) ?? one);
    Object.assign(whole, { [key]: now });
  }
  return whole;
}

/** Lists come whole. What didn't change in them stays the same object, so that it isn't drawn again. */
export function keepSame(
  change: Partial<DenState>,
  before: Partial<DenState>,
): Partial<DenState> {
  const kept: Partial<DenState> = { ...change };
  for (const key of Object.keys(change) as (keyof DenState)[]) {
    const next: unknown = change[key];
    const last: unknown = before[key];
    if (!Array.isArray(next) || !Array.isArray(last)) continue;
    const known = new Map(last.map((entry) => [JSON.stringify(entry), entry]));
    const list = next.map((entry) => known.get(JSON.stringify(entry)) ?? entry);
    const isSame =
      list.length === last.length &&
      list.every((entry, index) => entry === last[index]);
    Object.assign(kept, { [key]: isSame ? last : list });
  }
  return kept;
}

/**
 * A den that has just started sends empty lists for the systems that haven't answered yet. Such a
 * list doesn't mean that there is nothing, so what was known before stays. Those that `filled` names had
 * something in them, so there it does.
 */
export function keepKnown(
  next: Partial<DenState>,
  before: Partial<DenState>,
  filled: ReadonlySet<string> = new Set(),
): Partial<DenState> {
  const { connections = [] } = next;
  if (connections.every(({ answeredAt }) => answeredAt)) return next;
  const waiting = connections.some(({ state }) => state === "connecting");
  // An alert names its system, so it is over when that one no longer reports it. A system that never
  // answers must not keep the alerts of all others on screen.
  const last = {
    ...before,
    alerts: before.alerts?.filter(
      ({ source }) => !connections.find(({ id }) => id === source)?.answeredAt,
    ),
  };
  const known: Partial<DenState> = { ...next };
  const isEmpty = (value: unknown) =>
    Array.isArray(value) && value.length === 0;
  for (const key of Object.keys(next) as (keyof DenState)[]) {
    if (!isEmpty(next[key])) continue;
    // Which alerts are over is known above, for each system.
    if (key !== "alerts" && filled.has(key)) continue;
    if ((last[key] && !isEmpty(last[key])) || waiting) {
      Object.assign(known, { [key]: last[key] });
    }
  }
  return known;
}

async function lose() {
  stream?.close();
  stream = undefined;
  if (openedAt !== undefined && Date.now() - openedAt < steadyMs) {
    shortOnes += 1;
  }
  forgetOpening();
  const startsDropping = shortOnes >= mostShort && !live.isDropping;
  update({
    connected: false,
    // Screens that were waiting for the connection load now.
    ...(startsDropping && { isDropping: true, loadRound: live.loadRound + 1 }),
  });
  // The browser doesn't say why a stream was refused, so ask whether it was the session.
  const answer = await fetch("/api/session", {
    signal: AbortSignal.timeout(10_000),
  })
    .then(async (response) => {
      if (!response.ok) return undefined;
      return (await response.json()) as { loggedIn: boolean };
    })
    .catch(() => undefined);
  if (stream) return;
  if (answer?.loggedIn === false) return endSession(live.session === "in");

  stopWaiting();
  const wait = Math.min(1000 * 2 ** failures, longestWaitMs);
  failures += 1;
  clearTimeout(retry);
  retry = setTimeout(connect, wait * (0.75 + Math.random() / 2));
}

/** Without anything to show, the login is the only useful screen. */
function stopWaiting() {
  if (live.session === "unknown") update({ session: "out" });
}

function update(change: Partial<Live>) {
  live = { ...live, ...change };
  for (const listener of listeners) listener();
}

/** Phones close connections in the background without telling the page. */
function checkConnection() {
  if (document.visibilityState !== "visible" || live.session === "out") return;
  if (!stream || Date.now() - aliveAt > silenceMs) connect();
}

export function startLive() {
  connect();
  // A den that can't be reached often doesn't refuse, but says nothing.
  setTimeout(stopWaiting, emptyMs);
  addEventListener("online", checkConnection);
  addEventListener("offline", () => {
    if (live.session === "in") void lose();
  });
  document.addEventListener("visibilitychange", () => {
    checkConnection();
    if (document.visibilityState === "hidden") store();
  });
  setInterval(() => {
    if (stream && Date.now() - aliveAt > silenceMs) void lose();
  }, 5000);
  window.addEventListener("storage", (event) => {
    if (event.key !== storageKey) return;
    // Another tab logged out or in.
    if (event.newValue === null && live.session !== "out") endSession();
    if (event.newValue && live.session === "out") connect();
  });
}

let storing: ReturnType<typeof setTimeout> | undefined;

function storeSoon() {
  storing ??= setTimeout(store, 5000);
}

function store() {
  clearTimeout(storing);
  storing = undefined;
  if (live.session !== "in" || live.heardAt === undefined) return;
  try {
    localStorage.setItem(
      storageKey,
      JSON.stringify({ at: live.heardAt, state: shown }),
    );
  } catch {
    // The browser is out of space. The app works without a stored copy.
  }
}

function readStored(): { at: number; state: Partial<DenState> } | undefined {
  try {
    const text = localStorage.getItem(storageKey);
    return text === null ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
}
