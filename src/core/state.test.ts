import { expect, test } from "bun:test";
import type { Driver, ProposedUpdate } from "./drivers.ts";
import { LiveState } from "./state.ts";
import type { App, DenState, Pool, StateMessage, Vm } from "./types.ts";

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
      {
        id: machine.id,
        online: true,
        capabilities: ["apps"],
        startedAt: "one",
      },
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
        startedAt: undefined,
      },
    ],
  });
  expect(state.read().machines).toEqual([
    {
      ...machine,
      online: true,
      capabilities: ["apps", "storage"],
      startedAt: "one",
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
  const started = (startedAt: string) => [{ id: machine.id, startedAt }];
  const failed = { state: "failed", problem: "Gone." } as const;
  state.report("two", { connection: connected, machines: started("later") });
  state.report("one", { connection: connected, machines: started("earlier") });
  // While both answer, the later driver wins.
  expect(state.read().machines[0]?.startedAt).toBe("later");

  state.report("two", { connection: failed });
  expect(state.read().machines[0]?.startedAt).toBe("earlier");
  state.report("one", { connection: failed });
  expect(state.read().machines[0]?.startedAt).toBe("later");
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

test("how busy the machines are comes at once, and later together and only of those that changed", async () => {
  const state = new LiveState([machine], [driver("one"), driver("two")], 600);
  const messages: StateMessage[] = [];
  state.subscribe((json) => messages.push(JSON.parse(json)));
  const load = (machineId: string, cores: number) => [
    { machineId, cores, threads: 4, apps: [], vms: [] },
  ];
  const past = [
    {
      ...{ machineId: "a", processor: [0.1], memory: [0.1] },
      highest: { processor: 0.2, memory: 0.2 },
    },
  ];
  state.report("one", { loads: load("a", 1), pastLoads: past });
  await afterBurst();
  expect(messages[1]).toEqual({ loads: load("a", 1), pastLoads: past });
  // One that connects later is new too, and brings the news of the others along.
  state.report("one", { loads: load("a", 2) });
  state.report("two", { loads: load("b", 1) });
  await afterBurst();
  expect(messages[2]).toEqual({ loads: [...load("a", 2), ...load("b", 1)] });

  state.report("one", { loads: load("a", 2) });
  state.report("one", { loads: load("a", 3) });
  state.report("two", { loads: load("b", 1) });
  await afterBurst();
  // Nobody waits for these.
  expect(messages).toHaveLength(3);
  await Bun.sleep(600);
  expect(messages.slice(3)).toEqual([{ changed: { loads: load("a", 3) } }]);
  // Whoever comes later gets everything at first.
  const later: StateMessage[] = [];
  state.subscribe((json) => later.push(JSON.parse(json)));
  expect(later[0]!.loads).toEqual([...load("a", 3), ...load("b", 1)]);

  // After it was offline, its first numbers are news again.
  state.report("two", { loads: [] });
  await Bun.sleep(700);
  const before = messages.length;
  state.report("two", { loads: load("b", 2) });
  await afterBurst();
  expect(messages.slice(before)).toEqual([
    { loads: [...load("a", 3), ...load("b", 2)] },
  ]);
});

test("a machine that goes offline keeps the values it had", () => {
  const { state } = setUp();
  const disks = [{ name: "Disk", usage: { usedBytes: 1, totalBytes: 2 } }];
  const report = (online: boolean, more: object) =>
    state.report("one", {
      connection: connected,
      machines: [{ id: machine.id, online, ...more }],
    });
  report(true, { disks, startedAt: "2026-01-01T00:00:00.000Z" });
  report(false, { disks: undefined });
  expect(state.read().machines[0]).toMatchObject({ online: false, disks });

  report(true, {});
  expect(state.read().machines[0]).not.toHaveProperty("disks");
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

test("a new version belongs to the app whose files it changes, and to no other", () => {
  const { state } = setUp();
  const service = (name: string, image: string) => ({
    name,
    image,
    state: "running" as const,
  });
  const films = app("films", { services: [service("films", "films:1.0")] });
  state.report("one", {
    connection: connected,
    apps: [films, app("photos"), app("music"), app("radio")],
    appFiles: [
      { appId: "home-server/films", files: ["films", "films-extra"] },
      { appId: "home-server/photos", files: ["photos"] },
      // One file for two apps.
      { appId: "home-server/music", files: ["sound"] },
      { appId: "home-server/radio", files: ["sound"] },
    ],
  });
  const update = (
    id: string,
    files: string[],
    more: Partial<ProposedUpdate> = {},
  ): ProposedUpdate => ({
    id,
    commit: "c",
    url: "https://example.com",
    changes: [{ service: "films", from: "1.0", to: "1.1" }],
    major: false,
    hasNotes: false,
    files,
    images: { films: "films:1.1" },
    ...more,
  });
  const report = (...updates: ProposedUpdate[]) =>
    state.report("two", { connection: connected, updates });
  const updatesOf = (name: string) =>
    state.read().apps.find((one) => one.name === name)?.updates;

  report(
    update("major", ["films"], { major: true }),
    update("failed", ["films-extra"], { problem: "A check failed." }),
    update("small", ["films"]),
    update("stranger", ["somewhere/else"]),
  );
  expect(updatesOf("films")?.map(({ id }) => id)).toEqual([
    "small",
    "major",
    "failed",
  ]);
  expect(updatesOf("films")?.[0]).not.toHaveProperty("files");
  expect(state.read().apps[0]?.updateAvailable).toBe(true);
  expect(updatesOf("photos")).toBeUndefined();

  const tooMuch = expect.stringContaining("also changes other apps");
  report(
    update("both", ["films", "photos"]),
    update("shared", ["sound"]),
    update("script", ["photos", "photos/run.sh"]),
  );
  expect(updatesOf("films")).toMatchObject([{ id: "both", problem: tooMuch }]);
  expect(updatesOf("photos")).toMatchObject([
    { id: "both", problem: tooMuch },
    { id: "script", problem: tooMuch },
  ]);
  expect(updatesOf("music")).toMatchObject([{ problem: tooMuch }]);
  expect(state.findUpdate(films, "both")?.update.problem).toEqual(tooMuch);
  // Nobody can name a version of another app.
  expect(state.findUpdate(films, "script")).toBeUndefined();

  // Git has it, so it waits for the app and not for a person.
  report(update("done", ["films"], { accepted: true }));
  expect(updatesOf("films")).toMatchObject([{ id: "done", accepted: true }]);
  state.report("one", {
    apps: [app("films", { services: [service("films", "films:1.1")] })],
  });
  expect(updatesOf("films")).toBeUndefined();
});

test("other changes in Git are shown next to a version, but not the version itself", () => {
  const { state } = setUp();
  const films = (version: string) =>
    app("films", {
      services: [
        { name: "films", image: `films:${version}`, state: "running" as const },
      ],
    });
  const files = [{ path: "films", url: "https://example.com" }];
  const report = (
    id: string,
    images?: Record<string, string>,
    version = "1.0",
  ) =>
    state.report("one", {
      connection: connected,
      apps: [films(version)],
      appFiles: [
        {
          appId: "home-server/films",
          files: ["films"],
          undeployed: { id, files, images, contents: { films: id } },
        },
      ],
    });
  const update: ProposedUpdate = {
    id: "u",
    commit: "c",
    url: "https://example.com",
    changes: [{ service: "films", from: "1.0", to: "1.1" }],
    major: false,
    hasNotes: false,
    files: ["films"],
    images: { films: "films:1.1" },
  };
  const other = { ...update, id: "other", images: { films: "films:2.0" } };
  const shown = () => state.read().apps[0]?.otherChanges;

  report("a");
  // Without a proposed version, nothing changes.
  expect(shown()).toBeUndefined();
  state.report("two", { connection: connected, updates: [update] });
  expect(shown()).toEqual({ id: "a", files });
  expect(state.findUpdate(films("1.0"), "u")?.undeployed).toBe("a");

  // Someone merged another version by hand, which nobody has seen here.
  report("b", { films: "films:1.5" });
  expect(shown()).toEqual({ id: "b", files });
  // The den accepted this one itself, and the page says that it's unfinished.
  report("c", { films: "films:1.1" });
  state.report("two", { updates: [{ ...update, accepted: true }, other] });
  expect(shown()).toBeUndefined();
  expect(state.findUpdate(films("1.0"), "other")?.undeployed).toBe("c");
  // It runs, although nobody noted the start.
  report("c", { films: "films:1.1" }, "1.1");
  expect(state.read().apps[0]?.updates).toHaveLength(1);
  expect(shown()).toBeUndefined();
});

test("saved settings wait until the app starts again, and aren't called other changes", () => {
  const github = { ...driver("github"), saveSettings: async () => "" };
  const state = new LiveState([machine], [driver("one"), github]);
  const files = [{ path: "films", url: "https://example.com" }];
  const report = (runs: string, contents?: Record<string, string>) =>
    state.report("one", {
      connection: connected,
      apps: [app("films")],
      appFiles: [
        {
          appId: "home-server/films",
          files: ["films", "extra"],
          runs,
          undeployed: contents && { id: "d", files, contents },
        },
      ],
    });
  const saved: ProposedUpdate = {
    id: "s",
    commit: "c",
    url: "https://example.com",
    changes: [],
    major: false,
    hasNotes: false,
    accepted: true,
    settings: true,
    files: ["films"],
    images: {},
    contents: { films: "new" },
    replaces: "1111111",
  };
  const films = () => state.read().apps[0]!;

  // Whoever opens the settings has to know what else would come along.
  report("1111111", { films: "other" });
  expect(films().settingsInGit).toEqual({ otherChanges: { id: "d", files } });
  expect(films().otherChanges).toBeUndefined();

  state.report("github", { connection: connected, updates: [saved] });
  report("1111111", { films: "new" });
  expect(films().updates).toMatchObject([{ id: "s", settings: true }]);
  expect(films().updates?.[0]).not.toHaveProperty("contents");
  expect(films().otherChanges).toBeUndefined();
  expect(films().settingsInGit).toEqual({});
  expect(state.findUpdate(films(), "s")?.undeployed).toBe("d");

  // Someone pushed to the same file, or to another one of this app, after that.
  report("1111111", { films: "newer" });
  expect(films().otherChanges?.id).toBe("d");
  report("1111111", { films: "new", extra: "newer" });
  expect(films().otherChanges?.id).toBe("d");

  // It has started from a newer commit, whoever did that.
  report("2222222");
  expect(films().updates).toBeUndefined();
});

test("settings can be changed only where Git and the app allow it", () => {
  const github = { ...driver("github"), saveSettings: async () => "" };
  const appFiles = [
    { appId: "home-server/films", files: ["films", "shared"] },
    { appId: "home-server/photos", files: ["shared"] },
    // On a machine that isn't in the list, so nobody sees it here.
    { appId: "6b2a0979", files: ["by-hand"] },
    { appId: "home-server/by-hand", files: ["by-hand"] },
  ];
  const apps = ["films", "photos", "by-hand", "new"].map((name) => app(name));
  const open = (state: LiveState) => {
    state.report("one", { connection: connected, apps, appFiles });
    return state
      .read()
      .apps.filter(({ settingsInGit }) => settingsInGit)
      .map(({ name }) => name);
  };
  expect(open(new LiveState([machine], [driver("one")]))).toEqual([]);
  const state = new LiveState([machine], [driver("one"), github]);
  expect(open(state)).toEqual(["films", "photos", "by-hand"]);
  expect(state.findFiles(apps[0]!)?.files).toEqual([
    { file: "films", others: [] },
    { file: "shared", others: ["photos"] },
  ]);
  expect(state.findFiles(apps[3]!)).toBeUndefined();
  expect(state.findFiles(apps[2]!)?.files).toEqual([
    { file: "by-hand", others: ["Another app"] },
  ]);
});

test("the work of a report grows with the number of apps, not with its square", () => {
  const readsWith = (count: number) => {
    const apps = Array.from({ length: count }, (_, n) => app(`app-${n}`));
    let reads = 0;
    const appFiles = apps.map(({ id }) => ({
      appId: id,
      get files() {
        reads += 1;
        return [`${id}/compose.yaml`];
      },
    }));
    const { state } = setUp();
    state.report("one", { connection: connected, apps, appFiles });
    return reads;
  };
  expect(readsWith(100)).toBeLessThanOrEqual(10 * readsWith(10));
});
