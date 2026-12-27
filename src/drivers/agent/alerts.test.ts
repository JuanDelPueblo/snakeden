import { expect, test } from "bun:test";
import { openTestDatabase } from "../../core/test-database.ts";
import type { DenState, Pool } from "../../core/types.ts";
import { Inbox } from "../../features/notifications/inbox.ts";
import { Watcher } from "../../features/notifications/watcher.ts";
import type { DiskReport } from "../../agent/protocol.ts";
import { alertsOf, withLevels } from "./alerts.ts";
import { reportOf } from "./fake-agent.ts";
import { poolsOf } from "./report.ts";

const machine = { id: "home-server", name: "Home server" };
const finder = () => {
  const find = alertsOf("agent:home-server", machine);
  return (change: Parameters<typeof reportOf>[0]) => {
    const report = reportOf(change);
    return find(report, poolsOf(machine.id, report), false);
  };
};
const disk = (change: Partial<DiskReport> = {}): DiskReport => ({
  id: "disk-1",
  name: "sda",
  sizeBytes: 4e12,
  kind: "hdd",
  condition: "healthy",
  ...change,
});

test("a failing disk is critical, and stays the same alert", () => {
  const find = finder();
  const report = {
    disks: [disk({ condition: "failing", problem: "12 bad sectors." })],
  };
  const [first] = find(report);
  expect(first).toMatchObject({
    id: "agent:home-server/failing/disk-1",
    source: "agent:home-server",
    machineId: "home-server",
    level: "critical",
    isAboutStorage: true,
    title: "Disk sda in Home server is failing",
    text: "12 bad sectors.",
  });
  expect(find(report)).toEqual([first!]);
  expect(find({ disks: [disk()] })).toEqual([]);
});

test("a disk that its pool has given up has failed, and is still the same alert", () => {
  const report = reportOf({ disks: [disk({ condition: "failing" })] });
  const pool = (name: string): Pool => ({
    ...{ id: "home-server/tank", machineId: machine.id, name: "tank" },
    ...{ condition: "healthy", toleratesFailures: 0, contents: [] },
    usage: { usedBytes: 0, totalBytes: 1 },
    disks: [{ name, sizeBytes: 1, kind: "hdd", condition: "failed" }],
  });
  const find = alertsOf("agent:home-server", machine);
  const [failing] = find(report, [pool("sdb")], false);
  const [failed] = find(report, [pool("sda")], false);
  expect(failing!.title).toBe("Disk sda in Home server is failing");
  expect(failed).toMatchObject({
    ...{ id: failing!.id, since: failing!.since },
    title: "Disk sda in Home server has failed",
  });
});

test("a hot disk is judged by its own limit, and doesn't flap", () => {
  const levels = (change: Partial<DiskReport>, ...temperatures: number[]) => {
    const find = finder();
    return temperatures.map(
      (temperatureC) =>
        find({ disks: [disk({ ...change, temperatureC })] })[0]?.level,
    );
  };
  expect(levels({}, 55, 56, 51, 50, 55, 66, 61, 60, 50)).toEqual([
    undefined,
    "warning",
    "warning",
    undefined,
    undefined,
    "critical",
    "critical",
    "warning",
    undefined,
  ]);
  expect(levels({ kind: "ssd" }, 70, 71)).toEqual([undefined, "warning"]);
  expect(levels({ hottestC: 85, kind: "ssd" }, 80, 86, 96)).toEqual([
    undefined,
    "warning",
    "critical",
  ]);
  expect(levels({ hottestC: 0 }, 40)).toEqual([undefined]);
});

test("errors of the memory and a wrong clock are told", () => {
  const find = finder();
  expect(find({ memoryErrors: 0 })).toEqual([]);
  expect(find({ memoryErrors: 3 })).toMatchObject([
    {
      ...{ level: "critical", title: "The memory of Home server has errors" },
      text: "3 errors couldn't be corrected, so data can get damaged.",
    },
  ]);
  const clock = { ...machine, clockOffMs: 5 * 60_000 };
  const look = alertsOf("agent:home-server", clock);
  const titles = () => look(reportOf(), [], false).map(({ title }) => title);
  expect(titles()).toEqual([]);
  for (const [minutes, off] of [
    [90, "90 minutes behind"],
    [-7, "7 minutes ahead"],
    [-180, "3 hours ahead"],
    [72 * 60, "3 days behind"],
  ] as const) {
    clock.clockOffMs = minutes * 60_000;
    expect(titles()).toEqual([`The clock of Home server is ${off}`]);
  }
});

test("a disk that never manages its tests is named", () => {
  const find = alertsOf("agent:home-server", machine);
  const own = {
    ...{ now: new Date().toISOString(), missingPools: [], shares: [] },
    ...{ exports: [], snapshots: [], vms: [], news: [] },
    untestedDisks: [{ id: "disk-1", name: "sda", problem: "It's too busy." }],
  };
  expect(find(reportOf(), [], false, [], own)).toMatchObject([
    {
      ...{ level: "warning", diskId: "disk-1", text: "It's too busy." },
      title: "Disk sda in Home server hasn't been tested for long",
    },
  ]);
});

test("the battery says in its title how long it lasts", () => {
  const find = alertsOf("agent:home-server", machine);
  const own = {
    ...{ now: new Date().toISOString(), missingPools: [], shares: [] },
    ...{ exports: [], snapshots: [], vms: [], news: [] },
  };
  const battery = { power: "battery" as const, isLow: false };
  const look = (change: object) =>
    find(reportOf(), [], false, [], {
      ...own,
      ups: { ...battery, needsNewBattery: false, ...change },
    });
  for (const [change, title] of [
    [{ runtimeSeconds: 1500 }, "Home server has 25 minutes left on battery"],
    [{ runtimeSeconds: 60 }, "Home server has 1 minute left on battery"],
    [{}, "Home server is running on battery"],
    [
      { runtimeSeconds: 60, isLow: true },
      "Home server is about to shut down on low battery",
    ],
    [
      { power: "outlet", needsNewBattery: true },
      "The UPS of Home server needs a new battery",
    ],
    [
      { power: "unknown", problem: "Gone." },
      "The UPS of Home server doesn't answer",
    ],
  ] as const) {
    const [alert, ...others] = look(change);
    expect(alert).toMatchObject({ title, part: "ups" });
    expect(alert).not.toHaveProperty("text");
    expect(alert?.endTitle).toBe(
      title.includes("UPS") ? undefined : "Home server is back on mains power",
    );
    expect(others).toEqual([]);
  }
});

test("after an outage, one alert says what came back", () => {
  const find = alertsOf("agent:home-server", machine);
  const at = new Date().toISOString();
  const own = {
    ...{ now: at, missingPools: [], shares: [], exports: [], snapshots: [] },
    ...{ vms: [], news: [] },
  };
  const back = {
    ...{ at, cause: "cut" as const, apps: 12, vms: 1 },
    ...{ missingApps: [] as string[], missingVms: [] as string[] },
  };
  const look = (change: Partial<typeof back>) =>
    find(reportOf(), [], false, [], {
      ...own,
      comeback: { ...back, ...change },
    });
  expect(look({})).toMatchObject([
    {
      ...{ level: "info", title: "Home server is back after an outage" },
      text: "The machine had gone off without shutting down, for example because of a power cut. Everything runs again: 12 apps and 1 VM.",
    },
  ]);
  expect(
    look({ missingApps: ["Wiki", "Photos"], missingVms: ["dev"] }),
  ).toMatchObject([
    {
      level: "warning",
      title: "2 apps and 1 VM on Home server didn't come back after an outage",
      text: expect.stringContaining(
        " Wiki, Photos and the VM dev didn't come back.",
      ),
    },
  ]);
  expect(look({ missingVms: ["dev"] })[0]?.title).toBe(
    "The VM dev on Home server didn't come back after an outage",
  );
  expect(look({ missingApps: ["Wiki", "Photos"] })[0]?.title).toBe(
    "Wiki and Photos on Home server didn't come back after an outage",
  );
});

test("space runs out by share and by size, and doesn't flap", () => {
  const find = finder();
  const level = (freeGb: number, totalGb: number, path = "/") =>
    find({
      fileSystems: [
        {
          path,
          usage: {
            totalBytes: totalGb * 1e9,
            usedBytes: (totalGb - freeGb) * 1e9,
          },
        },
      ],
    })[0]?.level;
  // 5% of a large disk is a lot of room.
  expect(level(200, 4000)).toBeUndefined();
  expect(level(15, 100)).toBeUndefined();
  expect(level(9, 100)).toBe("warning");
  expect(level(11, 100)).toBe("warning");
  expect(level(12.5, 100)).toBeUndefined();
  expect(level(11, 100)).toBeUndefined();
  expect(level(4, 100)).toBe("critical");
  expect(level(5.5, 100)).toBe("critical");
  expect(level(6.5, 100)).toBe("warning");
});

test("folders on the same disk count once, and one that can't be written never", () => {
  const usage = { totalBytes: 100e9, usedBytes: 99e9 };
  const fileSystems = [
    { path: "/home", usage },
    { path: "/", usage },
    {
      path: "/mnt/image",
      usage: { totalBytes: 5, usedBytes: 5 },
      readOnly: true,
    },
  ];
  const alerts = finder()({ fileSystems });
  expect(alerts.map(({ title }) => title)).toEqual([
    "Home server is almost out of space",
  ]);
  // Each bar has the colour of the alert about its space, also where that names another folder.
  const levels = withLevels({ ...reportOf(), fileSystems }, alerts);
  expect(levels.map(({ level }) => level)).toEqual([
    "critical",
    "critical",
    undefined,
  ]);
});

test("identical readings on different drives produce independent space alerts", () => {
  const usage = { totalBytes: 100e9, usedBytes: 99e9 };
  const fileSystems = [
    { path: "/archive", usage, device: "sda1", diskIds: ["a"] },
    { path: "/videos", usage, device: "sdb1", diskIds: ["b"] },
    { path: "/photos", usage, device: "sdb2", diskIds: ["b"] },
  ];
  const alerts = finder()({ fileSystems });
  expect(alerts).toHaveLength(3);
  const onlyVideos = alerts.filter(({ id }) => id.endsWith("/videos"));
  const levels = withLevels({ ...reportOf(), fileSystems }, onlyVideos);
  expect(levels.map(({ level }) => level)).toEqual([
    undefined,
    "critical",
    undefined,
  ]);
});

test("a restart becomes a problem after a week, under one title", () => {
  const find = finder();
  const ago = (days: number) =>
    new Date(Date.now() - days * 24 * 60 * 60_000).toISOString();
  expect(find({ restartNeededSince: ago(6.9) })).toEqual([]);
  const since = ago(7);
  expect(find({ restartNeededSince: since })).toMatchObject([
    {
      title: "Home server needs a restart for its update",
      level: "warning",
      since,
    },
  ]);
  expect(find({ restartNeededSince: ago(30) })[0]?.title).toBe(
    "Home server needs a restart for its update",
  );
});

test("a pool has one alert with the words of the pool", () => {
  const pool = {
    name: "tank",
    condition: "degraded",
    problem: "Disk sda in pool tank has failed",
    advice: "Replace the disk.",
    usage: { usedBytes: 1, totalBytes: 2 },
    toleratesFailures: 0,
    disks: [],
    contents: [],
  } as const;
  const alerts = finder()({ pools: [{ ...pool, disks: [], contents: [] }] });
  expect(alerts).toMatchObject([
    {
      poolId: "home-server/tank",
      level: "critical",
      isAboutStorage: true,
      title: "Home server · Disk sda in pool tank has failed",
      text: "Replace the disk.",
    },
  ]);
});

test("one machine has 20 alerts at most, the worst first", () => {
  const disks = Array.from({ length: 60 }, (_, index) =>
    disk({
      id: `disk-${index}`,
      temperatureC: 60,
      condition: index === 59 ? "failing" : "healthy",
    }),
  );
  const alerts = finder()({ disks });
  expect(alerts).toHaveLength(20);
  expect(alerts[0]?.level).toBe("critical");
});

test("a machine that makes up new alerts all the time rings only so often", () => {
  const source = "agent:home-server";
  let now = Date.now();
  const find = alertsOf(source, machine, () => now);
  let rings = 0;
  const inbox = new Inbox(openTestDatabase(), {
    changed: () => {},
    push: (_, quiet) => void (quiet || rings++),
  });
  const watcher = new Watcher(inbox, () => []);
  const tell = (change: Parameters<typeof reportOf>[0], looks: number) => {
    const report = reportOf(change);
    const alerts = find(report, poolsOf(machine.id, report), false);
    const state = {
      connections: [{ id: source, name: "Disks", state: "connected" }],
      machines: [],
      operations: [],
      automations: [],
      dens: { role: "main" },
      alerts,
    } as unknown as DenState;
    for (let i = 0; i < looks; i++) watcher.look(state, (now += 5000));
    return alerts;
  };
  const failing = (name: string) =>
    Array.from({ length: 20 }, (_, index) =>
      disk({ id: `${name}-${index}`, condition: "failing" }),
    );
  const poolThatIs = (condition: "degraded" | "failed") => ({
    name: "tank",
    condition,
    usage: { usedBytes: 0, totalBytes: 1 },
    toleratesFailures: 1,
    disks: [],
    checkedAt: null,
    contents: [],
  });

  // Almost an hour in which one disk after the other fails, and then one of a pool that can't decide.
  for (let i = 0; i < 100; i++) tell({ disks: failing(`disk-${i}`) }, 7);
  expect(rings).toBeLessThanOrEqual(41);
  now += 60 * 60_000;
  rings = 0;
  for (let i = 0; i < 340; i++) {
    tell({ pools: [poolThatIs("degraded")] }, i === 0 ? 7 : 1);
    tell({ pools: [poolThatIs("failed")] }, 1);
  }
  expect(rings).toBeLessThanOrEqual(41);
  expect(tell({}, 1).map(({ title }) => title)).toEqual([
    "Home server reports more problems than SnakeDen shows",
  ]);

  // Afterwards, a real problem counts again.
  now += 60 * 60_000;
  expect(tell({ disks: failing("real") }, 1)).toHaveLength(20);
});

test("updates that wait, fail or stay away are told, one alert for each cause", () => {
  const ago = (days: number) =>
    new Date(Date.now() - days * 86_400_000).toISOString();
  const titles = (
    updates: NonNullable<Parameters<typeof reportOf>[0]>["updates"],
    more: Parameters<typeof reportOf>[0] = {},
  ) => finder()({ ...more, updates }).map(({ title }) => title);
  const next = (more: object) => ({
    runs: { name: "20261201", builtAt: ago(30) },
    available: { id: "a", to: "20261222", ...more },
  });
  expect(titles(next({ since: ago(6) }))).toEqual([]);
  expect(titles(next({ since: ago(8) }))).toEqual([
    "An update for Home server has waited for a week",
  ]);
  expect(titles(next({ since: ago(0.2), isUrgent: true }))).toEqual([]);
  // Another one has waited for days, and only the newest closes a hole.
  const fresh = { since: ago(3), urgentSince: ago(0.1), isUrgent: true };
  expect(titles(next(fresh))).toEqual([]);
  const urgent = next({ since: ago(1), isUrgent: true });
  const closes = "An update for Home server closes a serious security hole";
  expect(titles(urgent)).toEqual([closes]);

  // Whoever has paused them only hears of what matters.
  const pausedAt = ago(20);
  expect(titles({ ...next({ since: ago(8) }), pausedAt })).toEqual([]);
  expect(finder()({ updates: { ...urgent, pausedAt } })).toMatchObject([
    { title: closes, part: "updates" },
  ]);
  expect(titles(next({ since: ago(8), failedBefore: true }))).toEqual([
    "An update of Home server failed and was undone",
  ]);
  expect(titles({ ...next({}), isRefused: true })).toEqual([
    "Home server refused an update that SnakeDen hasn't signed",
  ]);

  expect(titles({ checkedAt: ago(0), wentBackFrom: "20261212" })).toEqual([
    "The version of December 12, 2026 failed on Home server and was undone",
  ]);

  const checkedAt = ago(0);
  const runs = { name: "20261201", builtAt: ago(15) };
  // A new machine hasn't looked yet.
  expect(titles({ runs })).toEqual([]);
  const none = "Home server got no updates for two weeks";
  expect(titles({ checkedAt, runs })).toEqual([none]);
  expect(finder()({ updates: { runs, problem: "No network." } })).toMatchObject(
    [{ title: none, part: "updates" }],
  );
  expect(titles({ checkedAt, runs: { ...runs, builtAt: ago(13) } })).toEqual(
    [],
  );
  expect(titles({ checkedAt, runs, pausedAt })).toEqual([]);
  expect(titles({ checkedAt, runs }, { restartNeededSince: ago(1) })).toEqual(
    [],
  );
});
