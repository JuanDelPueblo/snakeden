import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import type { Alert, App, Connection } from "@/core/types.ts";
import {
  connect,
  endSession,
  keepKnown,
  keepSame,
  onServedVersion,
  readLive,
  steadyMs,
  wholeLists,
} from "@/web/live.ts";

const app = { id: "home-server/jellyfin" } as App;
const connection = (
  state: Connection["state"],
  answeredAt?: string,
): Connection => ({ id: "apps", name: "Apps", state, answeredAt });
const now = new Date().toISOString();

test("a den that has just started doesn't empty the screen", () => {
  const next = { connections: [connection("connecting")], apps: [] };
  expect(keepKnown(next, { apps: [app] }).apps).toEqual([app]);
});

test("the last entry can go while another system hasn't answered yet", () => {
  const next = { connections: [connection("connecting")], apps: [] };
  const filled = new Set(["apps"]);
  expect(keepKnown(next, { apps: [app] }, filled).apps).toEqual([]);
});

test("a list is unknown, not empty, until its system has answered", () => {
  const next = { connections: [connection("connecting")], apps: [] };
  expect(keepKnown(next, {}).apps).toBeUndefined();
});

test("a list is empty once every system has answered", () => {
  const next = { connections: [connection("connected", now)], apps: [] };
  expect(keepKnown(next, { apps: [app] }).apps).toEqual([]);
});

test("a system that never answered doesn't leave the screen loading", () => {
  const next = { connections: [connection("failed")], apps: [] };
  expect(keepKnown(next, {}).apps).toEqual([]);
});

test("an alert goes away when its system says so, whatever the others do", () => {
  const alert = (source: string) => ({ id: source, source }) as Alert;
  const before = { alerts: [alert("apps"), alert("ntfy")] };
  const answered = connection("connected", now);
  for (const state of ["failed", "connecting"] as const) {
    const other = { ...connection(state), id: "ntfy" };
    const next = { connections: [answered, other], alerts: [] };
    expect(keepKnown(next, before).alerts).toEqual([alert("ntfy")]);
  }
});

test("only what changed in a list is a new object", () => {
  const entry = (name: string, state = "running") =>
    ({ id: `home-server/${name}`, state }) as App;
  const before = { apps: [entry("films"), entry("music")] };
  const same = keepSame({ apps: [entry("films"), entry("music")] }, before);
  expect(same.apps).toBe(before.apps);

  const next = [entry("books"), entry("films"), entry("music", "stopped")];
  const { apps } = keepSame({ apps: next }, before);
  expect(apps).toEqual(next);
  expect(apps?.[1]).toBe(before.apps[0]!);

  const fewer = keepSame({ apps: [entry("films")] }, before);
  expect(fewer.apps).toEqual([entry("films")]);
  expect(keepSame({ apps: next }, {}).apps).toEqual(next);
});

test("only the machines that changed are put into the list", () => {
  const load = (machineId: string, cores: number) => ({
    ...{ machineId, cores, apps: [], vms: [] },
  });
  const before = { loads: [load("a", 1), load("b", 1)] };
  const change = wholeLists(
    { apps: [], changed: { loads: [load("b", 2)] } },
    before,
  );
  expect(change).toEqual({ apps: [], loads: [load("a", 1), load("b", 2)] });
  expect(change.loads![0]).toBe(before.loads[0]!);
});

describe("a connection", () => {
  /** The streams that the page has opened, the newest last. */
  let streams: Stream[] = [];
  class Stream extends EventTarget {
    constructor() {
      super();
      streams.push(this);
    }
    close() {}
  }
  const real = { fetch: globalThis.fetch, EventSource: globalThis.EventSource };
  beforeEach(() => {
    jest.useFakeTimers();
    streams = [];
    Object.assign(globalThis, {
      EventSource: Stream,
      fetch: async () => Response.json({ loggedIn: true }),
    });
    connect();
  });
  afterEach(() => {
    // Forgets what the streams of this test have left behind.
    endSession();
    jest.useRealTimers();
    Object.assign(globalThis, real);
  });

  const open = () => streams.at(-1)!.dispatchEvent(new Event("open"));
  /** Breaks the newest stream, and waits until the page has asked about its session. */
  async function drop() {
    streams.at(-1)!.dispatchEvent(new Event("error"));
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
  }
  /** How long it takes until the page opens the next stream. */
  function waitForNext(): number {
    const count = streams.length;
    let waited = 0;
    while (streams.length === count) {
      jest.advanceTimersByTime(100);
      waited += 100;
    }
    return waited;
  }
  async function breakSoon() {
    open();
    jest.advanceTimersByTime(1000);
    await drop();
    return waitForNext();
  }

  test("is back at once after one drop", async () => {
    open();
    jest.advanceTimersByTime(steadyMs);
    const round = readLive().loadRound;
    await drop();
    expect(readLive()).toMatchObject({ connected: false, isDropping: false });
    expect(waitForNext()).toBeLessThanOrEqual(1300);
    open();
    expect(readLive()).toMatchObject({ connected: true, isDropping: false });
    expect(readLive().loadRound).toBe(round + 1);
  });

  test("keeps dropping after several short ones, and waits longer", async () => {
    const waits = [await breakSoon(), await breakSoon()];
    expect(readLive().isDropping).toBeFalse();
    waits.push(await breakSoon(), await breakSoon(), await breakSoon());
    expect(readLive().isDropping).toBeTrue();
    // Each about twice the one before, give or take a quarter.
    expect(waits.at(-1)).toBeGreaterThanOrEqual(12_000);

    const round = readLive().loadRound;
    open();
    // What the stream says still counts, but nothing loads again yet.
    expect(readLive()).toMatchObject({ connected: true, isDropping: true });
    expect(readLive().loadRound).toBe(round);
  });

  test("is good again once it has lasted", async () => {
    for (let times = 0; times < 4; times += 1) await breakSoon();
    open();
    const round = readLive().loadRound;
    jest.advanceTimersByTime(steadyMs - 1);
    expect(readLive().isDropping).toBeTrue();
    jest.advanceTimersByTime(1);
    expect(readLive()).toMatchObject({ isDropping: false });
    expect(readLive().loadRound).toBe(round + 1);
    // And the next break is a single one again.
    await drop();
    expect(readLive().isDropping).toBeFalse();
    expect(waitForNext()).toBeLessThanOrEqual(1300);
  });

  test("that is opened again on purpose doesn't count as dropping", () => {
    for (let times = 0; times < 4; times += 1) {
      open();
      connect();
    }
    expect(readLive().isDropping).toBeFalse();
  });

  test("says which version of the app the den serves", () => {
    const heard: string[] = [];
    const say = (version: string) =>
      streams
        .at(-1)!
        .dispatchEvent(
          new MessageEvent("app", { data: JSON.stringify({ version }) }),
        );
    say("one");
    onServedVersion((version) => heard.push(version));
    say("two");
    expect(heard).toEqual(["one", "two"]);
  });

  test("is forgotten with the session", async () => {
    for (let times = 0; times < 4; times += 1) await breakSoon();
    endSession();
    expect(readLive()).toMatchObject({ session: "out", isDropping: false });
  });
});
