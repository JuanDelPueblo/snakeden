import { expect, test } from "bun:test";
import type { Driver } from "./drivers.ts";
import { LiveState } from "./state.ts";
import type { App, DenState, Pool, Vm } from "./types.ts";

const driver = (id: string): Driver => ({ id, name: id, run: async () => {} });
const machine = { id: "home-server", name: "Home server" };
const app = (name: string, more: Partial<App> = {}): App => ({
  id: `home-server/${name}`,
  machineId: "home-server",
  name,
  state: "running",
  services: [],
  links: [],
  updateAvailable: false,
  actions: [],
  ...more,
});

function setUp() {
  const state = new LiveState([machine], [driver("one"), driver("two")]);
  const messages: Partial<DenState>[] = [];
  const stop = state.subscribe((json) => messages.push(JSON.parse(json)));
  return { state, messages, stop };
}

const connected = { state: "connected" } as const;
const afterBurst = () => Bun.sleep(130);

test("machines are there before any driver answers, and drivers add to them", () => {
  const { state, messages } = setUp();
  expect(messages[0]?.machines).toEqual([
    { ...machine, online: null, capabilities: [] },
  ]);
  expect(messages[0]?.connections?.[0]?.state).toBe("connecting");

  state.report("one", {
    connection: connected,
    machines: [
      { id: machine.id, online: true, capabilities: ["apps"], cpuUse: 0.5 },
      { id: "stranger", online: true },
    ],
  });
  state.report("two", {
    connection: connected,
    machines: [
      {
        id: machine.id,
        name: "nas01",
        capabilities: ["storage", "apps"],
        cpuUse: undefined,
      },
    ],
  });
  expect(state.read().machines).toEqual([
    {
      ...machine,
      online: true,
      capabilities: ["apps", "storage"],
      cpuUse: 0.5,
    },
  ]);
});

test("a system that stopped answering can't keep a machine online", () => {
  const { state } = setUp();
  const online = (value: boolean) => [{ id: machine.id, online: value }];
  state.report("one", { connection: connected, machines: online(true) });
  state.report("two", { connection: connected, machines: online(false) });
  expect(state.read().machines[0]?.online).toBe(true);

  state.report("one", { connection: { state: "failed", problem: "Gone." } });
  expect(state.read().machines[0]?.online).toBe(false);

  // With nobody left to ask, the last known value stays.
  state.report("two", { connection: { state: "failed", problem: "Gone." } });
  expect(state.read().machines[0]?.online).toBe(true);
});

test("a system that stopped answering can't overwrite what another one says", () => {
  const { state } = setUp();
  const use = (cpuUse: number) => [{ id: machine.id, cpuUse }];
  const failed = { state: "failed", problem: "Gone." } as const;
  state.report("two", { connection: connected, machines: use(0.9) });
  state.report("one", { connection: connected, machines: use(0.1) });
  // While both answer, the later driver wins.
  expect(state.read().machines[0]?.cpuUse).toBe(0.9);

  state.report("two", { connection: failed });
  expect(state.read().machines[0]?.cpuUse).toBe(0.1);
  state.report("one", { connection: failed });
  expect(state.read().machines[0]?.cpuUse).toBe(0.9);
});

test("a driver replaces only its own entries, and owns them", () => {
  const { state } = setUp();
  state.report("one", { apps: [app("a"), app("shared", { name: "first" })] });
  state.report("two", { apps: [app("b"), app("shared", { name: "second" })] });
  state.report("one", { apps: [app("shared", { name: "first" })] });

  expect(state.read().apps.map(({ name }) => name)).toEqual(["first", "b"]);
  expect(state.find("apps", "home-server/b")?.driver.id).toBe("two");
  expect(state.find("apps", "home-server/shared")?.driver.id).toBe("one");
  expect(state.find("apps", "home-server/a")).toBeUndefined();

  // The same id can exist as an app and as a virtual machine.
  state.report("two", { vms: [{ id: "home-server/x" } as Vm] });
  expect(state.find("apps", "home-server/x")).toBeUndefined();
});

test("a lost connection keeps the last values and says when they were read", () => {
  const { state } = setUp();
  state.report("one", { connection: connected, apps: [app("a")] });
  const { answeredAt } = state.read().connections[0]!;
  expect(answeredAt).toBeDefined();

  state.report("one", { connection: { state: "failed", problem: "Gone." } });
  expect(state.read().connections[0]).toMatchObject({
    state: "failed",
    problem: "Gone.",
    answeredAt,
  });
  expect(state.read().apps).toHaveLength(1);

  state.report("one", { connection: connected });
  expect(state.read().connections[0]?.problem).toBeUndefined();
});

test("an app gets its size from the pools of another driver", () => {
  const { state } = setUp();
  const contents = [
    { label: "a", bytes: 5, appId: "home-server/a" },
    { label: "rest", bytes: 100 },
  ];
  state.report("one", { apps: [app("a"), app("b", { dataBytes: 1 })] });
  state.report("two", {
    pools: [
      { id: "p", contents },
      { id: "q", contents },
    ] as Pool[],
  });
  expect(state.read().apps.map(({ dataBytes }) => dataBytes)).toEqual([10, 1]);

  // Only "a" and "b" exist, so a guess about any other app is dropped.
  const guessed = (id: string) => ({ label: id, bytes: 1, appId: id });
  state.report("two", {
    pools: [
      {
        id: "p",
        contents: [guessed("home-server/b"), guessed("home-server/gone")],
      },
    ] as Pool[],
  });
  expect(state.read().pools[0]?.contents).toEqual([
    guessed("home-server/b"),
    { label: "home-server/gone", bytes: 1 },
  ]);
});

test("browsers get whole keys, once per burst and only when they changed", async () => {
  const { state, messages, stop } = setUp();
  state.report("one", { apps: [app("a")] });
  state.report("one", { apps: [app("a"), app("b")], alerts: [] });
  expect(messages).toHaveLength(1);
  await afterBurst();
  expect(messages).toHaveLength(2);
  expect(Object.keys(messages[1]!)).toEqual(["apps"]);
  expect(messages[1]?.apps).toHaveLength(2);

  state.report("one", { apps: [app("a"), app("b")] });
  await afterBurst();
  expect(messages).toHaveLength(2);

  stop();
  state.report("one", { apps: [] });
  await afterBurst();
  expect(messages).toHaveLength(2);
});

test("a machine that goes offline keeps the values it had", () => {
  const { state } = setUp();
  const disk = { usedBytes: 1, totalBytes: 2 };
  const report = (online: boolean, more: object) =>
    state.report("one", {
      connection: connected,
      machines: [{ id: machine.id, online, ...more }],
    });
  report(true, { disk, startedAt: "2026-01-01T00:00:00.000Z" });
  report(false, { disk: undefined });
  expect(state.read().machines[0]).toMatchObject({ online: false, disk });

  report(true, {});
  expect(state.read().machines[0]).not.toHaveProperty("disk");
});

test("an app isn't called gone while the system that knows it hasn't answered", () => {
  const apps = { ...driver("apps"), changeApp: async () => {} };
  const state = new LiveState([machine], [apps, driver("other")]);
  expect(() => state.find("apps", "home-server/jellyfin")).toThrow(
    "still connecting",
  );
  state.report("apps", {
    connection: { state: "failed", problem: "It doesn't answer." },
  });
  expect(() => state.find("apps", "home-server/jellyfin")).toThrow(
    "It doesn't answer.",
  );
  state.report("apps", { connection: connected, apps: [app("jellyfin")] });
  expect(state.find("apps", "home-server/jellyfin")).toBeDefined();
  expect(state.find("apps", "home-server/gone")).toBeUndefined();
});
