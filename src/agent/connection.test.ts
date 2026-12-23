import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  spyOn,
  test,
} from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Connection,
  denAddress,
  type Greeting,
  type Line,
  openLine,
  type Timing,
} from "./connection.ts";
import type { Job, Report, Request } from "./protocol.ts";
import { newKeyPair, newNonce } from "./seal.ts";
import { type State, Store } from "./store.ts";
import { startTestDen, type TestDen, until } from "./test-den.ts";

const cleanups: (() => unknown)[] = [];
let quiet: { mockRestore(): void }[] = [];
beforeEach(() => {
  quiet = [
    spyOn(console, "error").mockImplementation(() => {}),
    spyOn(console, "log").mockImplementation(() => {}),
  ];
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const spy of quiet) spy.mockRestore();
});

function den(options: Parameters<typeof startTestDen>[0] = {}): TestDen {
  const started = startTestDen(options);
  cleanups.push(() => started.stop());
  return started;
}

const helperKeys = newKeyPair();
const peripheryKey =
  "MCowBQYDK2VuAyEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";
const machines = { "home-server": helperKeys.publicKey };
const connectTo = (
  { url, keys }: { url: string; keys: { publicKey: string } },
  greeting: Partial<Greeting> = {},
  receive: (message: unknown, line: Line) => void = () => {},
) =>
  openLine({
    address: url,
    greeting: {
      kind: "connect",
      machineId: "home-server",
      run: newNonce(),
      keys: helperKeys,
      denKey: keys.publicKey,
      ...greeting,
    } as Greeting,
    receive,
    timeoutMs: 1000,
  });

const report = (): Report => ({
  now: new Date().toISOString(),
  bootId: "11111111-1111-4111-8111-111111111111",
  startedAt: "2026-01-01T00:00:00Z",
  helperVersion: 1,
  architecture: "x64",
  system: "Debian GNU/Linux 13 (trixie)",
  systemKind: "packages",
  disks: [],
  fileSystems: [],
  pools: [],
  jobs: [],
});

function keep(
  state: Partial<State> & Pick<State, "denKey" | "given">,
  timing: Partial<Timing> = {},
) {
  const folder = mkdtempSync(join(tmpdir(), "helper-line-"));
  const store = new Store(folder);
  store.save({
    addresses: [state.given],
    machineId: "home-server",
    keys: helperKeys,
    ...state,
  });
  const requests: { id: string; request: Request; fresh: boolean }[] = [];
  const connection = new Connection({
    store,
    readReport: async () => report(),
    receive: (id, request, { fresh }) => requests.push({ id, request, fresh }),
    timing: { firstWaitMs: 5, longestWaitMs: 20, refusedMs: 20, ...timing },
  });
  const stopping = new AbortController();
  const done = connection.keep(stopping.signal);
  const stop = async () => {
    stopping.abort();
    await done;
  };
  cleanups.push(async () => {
    await stop();
    rmSync(folder, { recursive: true });
  });
  return { store, connection, requests, stop };
}

test("only takes addresses with TLS, except on the same machine", () => {
  expect(denAddress("https://den.example.com/")).toBe(
    "https://den.example.com",
  );
  expect(denAddress("https://den.example.com:8443")).toBe(
    "https://den.example.com:8443",
  );
  expect(denAddress("http://localhost:4400")).toBe("http://localhost:4400");
  expect(denAddress("http://127.0.0.1:4400")).toBe("http://127.0.0.1:4400");
  for (const bad of [
    "http://den.example.com",
    "http://localhost.example.com",
    "https://den.example.com/path",
    "https://user:password@den.example.com",
    "https://den.example.com?x",
    "ftp://den.example.com",
    "den.example.com",
  ]) {
    expect(denAddress(bad)).toBeUndefined();
  }
});

describe("the greeting", () => {
  test("joins and hears what the den prepared", async () => {
    const joined = { type: "joined", name: "Home server" } as const;
    const home = den({ joined });
    const key = newNonce();
    const { promise, resolve } = Promise.withResolvers<unknown>();
    const line = await connectTo(
      home,
      { kind: "join", key, peripheryKey },
      resolve,
    );
    expect(line.machineId).toBe("home-server");
    expect(await promise).toEqual(joined);
    expect(home.machines["home-server"]).toBe(helperKeys.publicKey);
    expect(home.greetings[0]).toMatchObject({ peripheryKey });
  });

  test("doesn't join a den with another key than the command says", async () => {
    const home = den();
    const other = { url: home.url, keys: newKeyPair() };
    // This den checks what the helper signed, and so never even answers.
    await expect(
      connectTo(other, { kind: "join", key: newNonce(), peripheryKey }),
    ).rejects.toThrow("closed the connection");
    // This one pretends to have the key of the command.
    const impostor = den({
      welcome: (one) => ({ ...one, denKey: other.keys.publicKey }),
    });
    await expect(
      connectTo(
        { url: impostor.url, keys: impostor.keys },
        { kind: "join", key: newNonce(), peripheryKey },
      ),
    ).rejects.toThrow("another key");
  });

  test("hangs up when another key signed", async () => {
    const home = den({ machines, signWith: newKeyPair() });
    await expect(connectTo(home)).rejects.toThrow("another key");
  });

  test("hangs up when the welcome belongs to an earlier connection", async () => {
    let first: unknown;
    const home = den({ machines, welcome: (one) => (first ??= one) });
    (await connectTo(home)).close("Enough");
    await expect(connectTo(home)).rejects.toThrow("another key");
  });

  test("hangs up when the address in the welcome was changed", async () => {
    const home = den({
      machines,
      welcome: (one) => ({ ...one, url: "https://bad.example.com" }),
    });
    await expect(connectTo(home)).rejects.toThrow("another key");
  });

  test("a refusal can't steer the terminal", async () => {
    const home = den({ refuse: "The key\u001b[2J was used.\u202e" });
    const problem = await connectTo(home).catch((error: unknown) => error);
    expect(problem).toMatchObject({
      refused: true,
      message: "The key[2J was used.",
    });
  });

  test("gives up on a server that says nothing or something else", async () => {
    const mute = Bun.serve({
      port: 0,
      fetch: (request, server) => {
        server.upgrade(request);
      },
      websocket: { message() {} },
    });
    cleanups.push(() => mute.stop(true));
    const address = {
      url: `http://localhost:${mute.port}`,
      keys: newKeyPair(),
    };
    await expect(connectTo(address)).rejects.toThrow("in time");
    const page = Bun.serve({ port: 0, fetch: () => new Response("Hello") });
    cleanups.push(() => page.stop(true));
    await expect(
      connectTo({ ...address, url: `http://localhost:${page.port}` }),
    ).rejects.toThrow("Couldn't connect");
  });
});

describe("the line", () => {
  test("reports at once, passes requests on, and sends jobs", async () => {
    const home = den({ machines });
    const { connection, requests } = keep({
      denKey: home.keys.publicKey,
      given: home.url,
    });
    await until(() => home.heard.some(({ type }) => type === "report"));
    home.request("one", { kind: "report", findUpdates: true });
    await until(() => requests.length === 1);
    expect(requests[0]).toEqual({
      id: "one",
      request: { kind: "report", findUpdates: true },
      fresh: true,
    });
    const job: Job = { id: "one", kind: "report", status: "succeeded" };
    connection.sendJob(job);
    await until(() => home.jobs("one").length === 1);
    expect(home.jobs("one")).toEqual([job]);
  });

  test("closes when a message was changed or sent again", async () => {
    const home = den({ machines });
    const { requests } = keep({
      denKey: home.keys.publicKey,
      given: home.url,
    });
    const leave = (id: string) =>
      home.seal({ type: "request", id, after: 0, request: { kind: "leave" } });

    await until(() => home.heard.length === 1);
    home.sendRaw(leave("one").replace("leave", "goner"));
    await until(() => home.greetings.length === 2 && home.heard.length === 2);
    expect(requests).toEqual([]);

    const sealed = leave("two");
    home.sendRaw(sealed);
    home.sendRaw(sealed);
    await until(() => home.greetings.length === 3);
    expect(requests.map(({ id }) => id)).toEqual(["two"]);
  });

  test("answers what it doesn't understand and stays connected", async () => {
    const home = den({ machines });
    const { requests } = keep({
      denKey: home.keys.publicKey,
      given: home.url,
    });
    await until(() => home.heard.length === 1);
    const kinds = ["constructor", "__proto__", "toString", "run-command", 7];
    for (const [index, kind] of kinds.entries()) {
      home.request(`odd-${index}`, { kind, command: "id" });
      await until(() => home.jobs(`odd-${index}`)[0]?.status === "failed");
    }
    home.request("restart", { kind: "restart", bootId: "; reboot" });
    await until(() => home.jobs("restart")[0]?.kind === "restart");
    home.request("../../etc", { kind: "leave" });
    home.send({ type: "surprise" });
    home.request("last", { kind: "leave" });
    await until(() => requests.length === 1);
    expect(requests[0]!.id).toBe("last");
    expect(home.greetings).toHaveLength(1);
  });

  test("notices a request that was held back", async () => {
    const home = den({ machines });
    const line = await connectTo(home);
    const now = spyOn(performance, "now");
    cleanups.push(() => now.mockRestore());
    let clock = 1_000_000;
    now.mockImplementation(() => clock);

    // Nothing was sent after what the den names, so it can't be old.
    expect(line.isFresh(0)).toBe(true);
    line.send({ type: "alive" });
    clock += 59_000;
    expect(line.isFresh(0)).toBe(true);
    line.send({ type: "alive" });
    clock += 2000;
    expect(line.isFresh(0)).toBe(false);
    expect(line.isFresh(1)).toBe(true);
    expect(line.isFresh(2)).toBe(true);
    clock += 60_000;
    expect(line.isFresh(1)).toBe(false);
    expect(line.isFresh(2)).toBe(true);
    // The den can't have received what was never sent.
    expect(line.isFresh(3)).toBe(false);
    // The clock of the machine doesn't matter.
    setSystemTime(new Date("2020-01-01"));
    expect(line.isFresh(2)).toBe(true);
    setSystemTime();
  });

  test("gives signs of life, and leaves a den that doesn't answer", async () => {
    const home = den({ machines, silent: true });
    keep(
      { denKey: home.keys.publicKey, given: home.url },
      { aliveMs: 10, silenceMs: 100 },
    );
    await until(() => home.greetings.length === 2);
    expect(
      home.heard.filter(({ type }) => type === "alive").length,
    ).toBeGreaterThan(3);
  });

  test("connects again with the same number of its process", async () => {
    const home = den({ machines });
    keep({ denKey: home.keys.publicKey, given: home.url });
    await until(() => home.heard.length === 1);
    home.hangUp();
    await until(() => home.greetings.length === 2);
    const [first, second] = home.greetings;
    if (first?.type !== "connect" || second?.type !== "connect") {
      throw new Error("It should connect.");
    }
    expect(second.run).toBe(first.run);
    expect(second.nonce).not.toBe(first.nonce);
  });

  test("keeps its keys when it's refused, and asks again later", async () => {
    const home = den({ machines, refuse: "Not now." });
    const { store } = keep(
      { denKey: home.keys.publicKey, given: home.url },
      { refusedMs: 60 },
    );
    const before = store.read();
    await until(() => home.greetings.length === 1);
    await Bun.sleep(40);
    expect(home.greetings).toHaveLength(1);
    await until(() => home.greetings.length === 2);
    expect(store.read()).toEqual(before);
  });
});

describe("the address", () => {
  test("moves to the one that the den tells, and keeps the given one", async () => {
    const next = den({ machines });
    const old = den({ machines, keys: next.keys, url: next.url });
    const given = `http://127.0.0.1:${old.port}`;
    const { store } = keep({ denKey: next.keys.publicKey, given });
    await until(() => old.heard.length === 1);
    old.hangUp();
    await until(() => next.heard.length === 1);
    expect(store.read()).toMatchObject({ addresses: [next.url], given });
  });

  test("stays reachable when the new address leads nowhere or to someone else", async () => {
    const stranger = den({ machines });
    const keys = newKeyPair();
    const home = den({ machines, keys, url: stranger.url });
    const given = `http://127.0.0.1:${home.port}`;
    const { store } = keep({ denKey: keys.publicKey, given });
    await until(() => home.heard.length === 1);
    expect(store.read()!.addresses).toEqual([stranger.url, given]);
    home.hangUp();
    await until(() => home.greetings.length === 2);
    expect(stranger.greetings.length).toBeGreaterThan(0);
    expect(stranger.heard).toEqual([]);
    expect(store.read()!.given).toBe(given);
  });

  test("falls back to the given one when the one that worked is gone", async () => {
    const home = den({ machines });
    const { store } = keep({
      denKey: home.keys.publicKey,
      addresses: ["http://localhost:1"],
      given: home.url,
    });
    await until(() => home.heard.length === 1);
    expect(store.read()!.addresses).toEqual([home.url]);
  });

  test("ignores a new address without TLS", async () => {
    const home = den({ machines, url: "http://den.example.com" });
    const given = `http://localhost:${home.port}`;
    const { store } = keep({ denKey: home.keys.publicKey, given });
    await until(() => home.heard.length === 1);
    expect(store.read()!.addresses).toEqual([given]);
  });
});
