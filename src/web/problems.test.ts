import { expect, test } from "bun:test";
import type { Alert, App, Machine, Operation, Pool } from "@/core/types.ts";
import { findOutdated, findProblems } from "@/web/problems.ts";

const machine = (id: string, online: boolean): Machine => ({
  id,
  name: id,
  online,
  capabilities: ["apps"],
});
const app = (machineId: string, name: string, state: App["state"]): App => ({
  id: `${machineId}/${name}`,
  machineId,
  name,
  state,
  services: [],
  links: [],
  updateAvailable: false,
  actions: [],
});
const alert = (id: string, more: Partial<Alert> = {}): Alert => ({
  id,
  source: "sample-apps",
  level: "warning",
  title: id,
  since: "2026-05-02T00:00:00.000Z",
  ...more,
});
const pool = (more: Partial<Pool>): Pool => ({
  id: "home/tank",
  machineId: "home",
  name: "tank",
  condition: "degraded",
  usage: { usedBytes: 1, totalBytes: 2 },
  toleratesFailures: 1,
  disks: [],
  contents: [],
  ...more,
});
const titles = (state: Parameters<typeof findProblems>[0]) =>
  findProblems(state).map(({ title }) => title);

test("an offline machine is one problem, whatever follows from it", () => {
  const state = {
    machines: [machine("home", false), machine("cloud", true)],
    apps: [
      app("home", "one", "unhealthy"),
      app("home", "two", "partial"),
      app("cloud", "three", "partial"),
    ],
    pools: [pool({})],
    alerts: [alert("one is down", { machineId: "home", appId: "home/one" })],
    connections: [
      { id: "agent:home", name: "Storage", state: "failed" as const },
    ],
  };
  expect(titles(state)).toEqual([
    "home is offline",
    "three is only partly running",
  ]);
  expect(titles({ ...state, alerts: [] })[0]).toBe("home is offline");
});

test("a disk that failed before its machine went offline isn't forgotten", () => {
  const at = (day: number) => `2026-05-0${day}T00:00:00.000Z`;
  const home = { machineId: "home", level: "critical" } as const;
  expect(
    titles({
      machines: [{ ...machine("home", false), offlineSince: at(3) }],
      alerts: [
        alert("disk failed", { ...home, isAboutStorage: true, since: at(1) }),
        // A machine that is off isn't busy.
        alert("very busy", { ...home, since: at(1) }),
        alert("app down", { ...home, since: at(4) }),
      ],
    }),
  ).toEqual(["home is offline", "disk failed"]);
});

test("an alert and the state it is about are one problem, and lead to its page", () => {
  const found = findProblems({
    machines: [machine("home", true)],
    apps: [app("home", "one", "unhealthy")],
    pools: [pool({})],
    alerts: [
      alert("one isn't healthy", { machineId: "home", appId: "home/one" }),
      alert("disk failed", {
        machineId: "home",
        poolId: "home/tank",
        level: "critical",
      }),
      alert("update ready", { machineId: "home", level: "info" }),
    ],
  });
  expect(found.map(({ title, href }) => [title, href])).toEqual([
    ["disk failed", "/machines/home/storage#home/tank"],
    ["one isn't healthy", "/apps/home/one"],
  ]);
});

test("what nobody sent an alert for is still a problem", () => {
  expect(
    titles({
      machines: [machine("home", true)],
      connections: [{ id: "sample-apps", name: "Apps", state: "failed" }],
      pools: [pool({ toleratesFailures: 0 })],
      automations: [
        {
          id: "backup",
          name: "Back up",
          running: false,
          lastRun: { at: "2026-05-01T00:00:00.000Z", succeeded: false },
        },
      ],
    }),
  ).toEqual([
    "home · Pool tank has a problem",
    "Couldn't load apps",
    'Automation "Back up" failed',
  ]);
});

test("storage is outdated when nothing reads it, and only then", () => {
  const connection = {
    id: "agent:home",
    name: "Storage",
    state: "failed" as const,
    answeredAt: "2026-05-01T00:00:00.000Z",
  };
  const machines = [machine("home", true), machine("cloud", true)];
  const state = { machines, connections: [connection] };
  expect(findOutdated("home", state)?.reason).toBe("unreachable");
  expect(findOutdated("cloud", state)).toBeUndefined();
  expect(
    findOutdated("home", { ...state, machines: [machine("home", false)] }),
  ).toEqual({ reason: "offline", seenAt: connection.answeredAt });
});

test("a run that never began is a problem with its reason", () => {
  const [found] = findProblems({
    automations: [{ id: "backup", name: "Back up", running: false }],
    operations: [
      {
        id: "1",
        action: "run",
        title: "Run Back up",
        target: { kind: "automation", id: "backup", name: "Back up" },
        status: "failed",
        steps: [],
        startedAt: "2026-05-01T00:00:00.000Z",
        finishedAt: "2026-05-01T00:01:00.000Z",
        problem: "Home server doesn't answer.",
      },
    ],
  });
  expect(found).toMatchObject({
    title: 'Automation "Back up" failed',
    text: "Home server doesn't answer.",
  });
});

test("a change that hangs is a problem, and one that just runs isn't", () => {
  const change = {
    id: "1",
    action: "restart",
    title: "Restart Jellyfin",
    target: { kind: "app", id: "home/jellyfin", name: "Jellyfin" },
    status: "running",
    steps: [],
    startedAt: "2026-05-01T00:00:00.000Z",
  } satisfies Operation;
  const problem = "This is taking longer than usual. Check Jellyfin.";
  expect(titles({ operations: [change] })).toEqual([]);
  expect(titles({ operations: [{ ...change, problem }] })).toEqual([
    "Restarting Jellyfin is taking longer than usual",
  ]);
});

test("the title of an app with trouble names the part that causes it", () => {
  const media = (
    state: "partial" | "unhealthy",
    states: App["services"][number]["state"][],
  ) => ({
    ...app("home", "Media", state),
    services: ["sonarr", "radarr"].map((name, i) => ({
      name,
      image: "example",
      state: states[i]!,
    })),
  });
  const titleOf = (one: App) => titles({ apps: [one] })[0];
  expect(titleOf(media("partial", ["running", "stopped"]))).toBe(
    "Radarr in Media is stopped",
  );
  expect(titleOf(media("unhealthy", ["unhealthy", "running"]))).toBe(
    "Sonarr in Media isn't healthy",
  );
  expect(titleOf(media("unhealthy", ["unhealthy", "unhealthy"]))).toBe(
    "Media isn't healthy",
  );
  expect(titleOf(app("home", "Media", "partial"))).toBe(
    "Media is only partly running",
  );
});

test("a machine that someone restarts isn't a problem, and neither is what follows", () => {
  const restart: Operation = {
    id: "1",
    action: "restart",
    title: "Restart home",
    target: { kind: "machine", id: "home", name: "home" },
    status: "running",
    steps: [],
    startedAt: "2026-05-02T00:00:00.000Z",
  };
  const state = {
    machines: [machine("home", false)],
    apps: [app("home", "one", "unhealthy")],
  };
  expect(titles({ ...state, operations: [restart] })).toEqual([]);
  expect(
    titles({ ...state, operations: [{ ...restart, status: "failed" }] }),
  ).toEqual(["home is offline"]);

  // It's back, and its apps follow.
  const back = {
    ...state,
    machines: [machine("home", true)],
  };
  expect(titles({ ...back, operations: [restart] })).toEqual([]);
  expect(titles(back)).toEqual(["one isn't healthy"]);
});

test("a problem without a page of its own leads to its place on the page of its machine", () => {
  const alerts = [
    alert("failing", {
      ...{ machineId: "home", isAboutStorage: true, diskId: "a" },
    }),
    alert("battery", { machineId: "home", part: "ups" }),
    alert("copied", { machineId: "home" }),
    alert("silent", { machineId: "home", appId: "home/pihole", part: "dns" }),
    alert("share", {
      machineId: "home",
      isAboutStorage: true,
      shareId: "home/share Music",
    }),
    alert("snapshot", {
      machineId: "home",
      isAboutStorage: true,
      snapshotId: "home/tank/photos daily",
    }),
    alert("off", { machineId: "home", isAboutStorage: true }),
    alert("strange", { machineId: "none" }),
  ];
  const found = findProblems({
    ...{ alerts, machines: [machine("home", true)] },
    apps: [app("home", "pihole", "running")],
  });
  expect(found.map(({ href }) => href)).toEqual([
    "/machines/home/storage#disk%20a",
    "/machines/home/system#ups",
    "/machines/home/system#system",
    "/machines/home/system#dns",
    "/machines/home/storage#share%20home/share%20Music",
    "/machines/home/storage#snapshot%20home/tank/photos%20daily",
    "/storage",
    "/settings",
  ]);
});

test("an app that is being changed isn't a problem while its parts come and go", () => {
  const operation = (status: Operation["status"], kind: "app" | "vm") => ({
    ...{ id: "1", title: "Update one", action: "update", steps: [], status },
    startedAt: "2026-05-02T00:00:00.000Z",
    target: { kind, id: "home/one", name: "one" },
  });
  const about = (one: Operation) =>
    titles({
      ...{ machines: [machine("home", true)], operations: [one] },
      apps: [app("home", "one", "partial")],
    });
  expect(about(operation("running", "app"))).toEqual([]);
  // A VM can have the same id.
  const still = ["one is only partly running"];
  expect(about(operation("running", "vm"))).toEqual(still);
  expect(about(operation("succeeded", "app"))).toEqual(still);
});

test("a full disk of the den is a problem", () => {
  const notifications = { unread: 0, revision: 1 };
  expect(titles({ notifications })).toEqual([]);
  expect(
    titles({ notifications: { ...notifications, diskIsFull: true } }),
  ).toEqual(["SnakeDen's disk is full"]);
});
