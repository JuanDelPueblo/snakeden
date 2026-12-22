import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";
import { join, type JoinOptions } from "./join.ts";
import { newNonce } from "./seal.ts";
import { type State, Store } from "./store.ts";
import { startTestDen, type TestDen } from "./test-den.ts";

const access = {
  coreUrl: "https://komodo.example.com",
  version: "2.4.0",
  server: "home-server",
  corePublicKey: "MCowBQYDK2VuAyEA",
};

let folder: string;
let store: Store;
let events: string[];
/** The state that the running service has read, or undefined while it's stopped. */
let running: State | undefined;
let keysMade: number;
let options: JoinOptions;
let quiet: { mockRestore(): void }[];
const dens: TestDen[] = [];

beforeEach(() => {
  quiet = [
    spyOn(console, "log").mockImplementation(() => {}),
    spyOn(console, "error").mockImplementation(() => {}),
  ];
  folder = mkdtempSync(joinPath(tmpdir(), "helper-join-"));
  store = new Store(folder);
  events = [];
  running = undefined;
  keysMade = 0;
  options = {
    store,
    service: {
      stop: async () => void (running = undefined),
      restart: async () => void (running = store.read()),
      install: async () => void (running = store.read()),
      isConnected: async () => running !== undefined,
    },
    periphery: {
      problem: async () => undefined,
      async offerKey({ renew }) {
        if (renew) keysMade++;
        return `PeripheryKey${keysMade}`;
      },
      useKey: () => void events.push("use key"),
      start: async ({ server }) => void events.push(`start ${server}`),
      remove: async () => void events.push("remove"),
    },
  };
});
afterEach(async () => {
  for (const den of dens.splice(0)) await den.stop();
  for (const spy of quiet) spy.mockRestore();
  rmSync(folder, { recursive: true });
});

function newDen(options: Parameters<typeof startTestDen>[0] = {}) {
  const den = startTestDen({
    joined: { type: "joined", name: "Home server", access },
    ...options,
  });
  dens.push(den);
  return den;
}
const newCommand = (den: TestDen) => `${newNonce()}.${den.keys.publicKey}`;
const offeredTo = (den: TestDen) =>
  den.greetings.map((one) => one.type === "join" && one.peripheryKey);

test("joins over an installation from before, with new keys for everything", async () => {
  const old = newDen();
  expect(await join(old.url, newCommand(old), options)).toBe(0);
  const before = running!;
  const den = newDen();
  const command = newCommand(den);
  expect(await join(den.url, command, options)).toBe(0);
  const after = running!;
  expect(after).toEqual(store.read()!);
  expect(after.denKey).toBe(den.keys.publicKey);
  expect(after.keys.publicKey).toBe(den.machines["home-server"]!);
  expect(after.keys).not.toEqual(before.keys);
  expect(after.given).toBe(den.url);
  expect(events).toEqual([
    "use key",
    "start home-server",
    "use key",
    "start home-server",
  ]);

  // The same command again makes nothing new.
  expect(await join(den.url, command, options)).toBe(0);
  expect(running!.keys).toEqual(after.keys);
  expect(offeredTo(old)).toEqual(["PeripheryKey1"]);
  expect(offeredTo(den)).toEqual(["PeripheryKey2", "PeripheryKey2"]);
});

test("what was here before goes on when joining fails", async () => {
  const old = newDen();
  await join(old.url, newCommand(old), options);
  const before = running!;
  events = [];

  const refusing = newDen({ refuse: "This key was used already." });
  await expect(
    join(refusing.url, newCommand(refusing), options),
  ).rejects.toThrow("The den refused this machine: This key was used already.");
  const other = newDen();
  await expect(
    join(other.url, `${newNonce()}.${newNonce()}`, options),
  ).rejects.toThrow();
  expect(store.read()).toEqual(before);
  expect(running).toEqual(before);
  expect(events).toEqual([]);

  // The den has accepted it, but the disk is full.
  const save = spyOn(store, "save").mockImplementation(() => {
    throw new Error("ENOSPC");
  });
  const den = newDen();
  await expect(join(den.url, newCommand(den), options)).rejects.toThrow(
    "ENOSPC",
  );
  save.mockRestore();
  expect(running).toEqual(before);
});

test("tells the den before it joins that apps can't run, and gets them later", async () => {
  const log = spyOn(console, "log").mockImplementation(() => {});
  const problem = "Docker isn't installed.";
  options.periphery.problem = async () => problem;
  const name = "Home server";
  const without = newDen({
    joined: { type: "joined", name, problem: "It said that it can't." },
  });
  expect(await join(without.url, newCommand(without), options)).toBe(0);
  expect(without.greetings[0]).not.toHaveProperty("peripheryKey");
  const said = log.mock.calls.flat().filter((line) => /apps/i.test(line));
  expect(said).toEqual([`Apps can't run here. ${problem}`]);
  expect(events).toEqual([]);

  options.periphery.problem = async () => undefined;
  const den = newDen();
  expect(await join(den.url, newCommand(den), options)).toBe(0);
  expect(offeredTo(den)).toEqual(["PeripheryKey2"]);
  expect(events).toEqual(["use key", "start home-server"]);
});

test("without access, only the Periphery of another machine goes", async () => {
  const name = "Home server";
  const den = newDen({
    joined: { type: "joined", name, problem: "Komodo doesn't answer." },
  });
  expect(await join(den.url, newCommand(den), options)).toBe(0);
  await join(den.url, newCommand(den), options);
  expect(events).toEqual([]);

  // This one is a copy of another machine.
  store.save({ ...store.read()!, machineId: "original" });
  await join(den.url, newCommand(den), options);
  expect(events).toEqual(["remove"]);

  // The den says nothing about apps when they run there without its help.
  const listed = newDen({ joined: { type: "joined", name } });
  await join(listed.url, newCommand(listed), options);
  expect(events).toEqual(["remove"]);
});

test("still starts the service when Periphery doesn't start", async () => {
  options.periphery.start = async () => {
    throw new Error("No Docker");
  };
  const den = newDen();
  expect(await join(den.url, newCommand(den), options)).toBe(3);
  expect(running?.machineId).toBe("home-server");
});
