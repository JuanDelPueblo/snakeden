import { beforeEach, describe, expect, test } from "bun:test";
import { openTestDatabase } from "../../core/test-database.ts";
import type {
  Alert,
  Automation,
  DenState,
  Operation,
} from "../../core/types.ts";
import { Inbox, mostEntries } from "./inbox.ts";
import { pushMessage } from "./message.ts";
import { homeKey, Watcher } from "./watcher.ts";

const home = "home-server";
const start = Date.parse("2026-01-01T00:00:00Z");
const minutes = (count: number) => count * 60;

let state: DenState;
let inbox: Inbox;
let watcher: Watcher;
let now: number;
/** Changes that the state no longer has. */
let history: Operation[];
/** What the devices heard. A quiet change is in brackets. */
let heard: string[];
/** How often the inbox said that it changed. */
let changes: number;

beforeEach(() => {
  now = start;
  heard = [];
  changes = 0;
  history = [];
  state = {
    connections: [
      { id: "apps", name: "Apps", state: "connected" },
      {
        id: `agent:${home}`,
        name: "Storage on Home server",
        state: "connected",
      },
    ],
    machines: [
      { id: home, name: "Home server", online: true, capabilities: [] },
      { id: "cloud", name: "Cloud server", online: true, capabilities: [] },
    ],
    apps: [],
    bookmarks: [],
    vms: [],
    loads: [],
    pastLoads: [],
    pools: [],
    shares: [],
    snapshots: [],
    backups: [],
    alerts: [],
    automations: [],
    configSources: [],
    operations: [],
    notifications: { unread: 0, revision: 0 },
    profile: {},
    dens: { role: "main" },
  };
  const database = openTestDatabase();
  inbox = new Inbox(database, {
    changed: () => {
      changes += 1;
    },
    push: ({ title, resolvedAt }, quiet) => {
      const text = resolvedAt ? `over: ${title}` : title;
      heard.push(quiet ? `(${text})` : text);
    },
  });
  watcher = newWatcher();
});

const newWatcher = () =>
  new Watcher(inbox, (automationId) =>
    [...state.operations, ...history].filter(
      ({ target }) =>
        target.kind === "automation" && target.id === automationId,
    ),
  );

/** Lets time pass, with a look at the state every five seconds. */
function pass(seconds: number) {
  for (let step = 0; step < seconds; step += 5) {
    now += 5000;
    watcher.look(state, now);
  }
}

function setOnline(online: boolean | null) {
  state.machines[0]!.online = online;
}

function setConnection(index: number, state_: "connected" | "failed") {
  state.connections[index]!.state = state_;
}

function alert(more: Partial<Alert> = {}): Alert {
  return {
    id: "pool",
    source: `agent:${home}`,
    machineId: home,
    level: "warning",
    title: "A pool needs you",
    since: new Date(now).toISOString(),
    ...more,
  };
}

function page() {
  return inbox.page({}).notifications;
}

test("a machine that is offline for a moment is nobody's business", () => {
  setOnline(false);
  pass(minutes(2));
  setOnline(true);
  pass(minutes(10));
  setOnline(false);
  pass(minutes(2));
  expect(page()).toEqual([]);
});

test("an outage gives one notification, and one when it is over", () => {
  setOnline(false);
  pass(minutes(60));
  expect(heard).toEqual(["Home server is offline"]);
  expect(page()).toMatchObject([
    { level: "critical", machineId: home, read: false },
  ]);

  setOnline(true);
  pass(minutes(10));
  expect(heard).toEqual([
    "Home server is offline",
    "over: Home server is back online after 1 hour",
  ]);
  expect(page()).toMatchObject([{ read: true }]);
  // The title says it all, so there is no second line.
  expect(page()[0]!.text).toBeUndefined();
  expect(page()[0]!.resolvedAt).toBeString();

  setOnline(false);
  pass(minutes(5));
  expect(page()).toHaveLength(2);
});

test("every change must last from its own beginning", () => {
  setOnline(false);
  pass(minutes(3) + 5);
  expect(heard).toHaveLength(1);
  setOnline(true);
  pass(30);
  expect(heard).toHaveLength(1);
  pass(5);
  expect(heard).toHaveLength(2);
  expect(page()).toMatchObject([
    { title: "Home server is back online after 3 minutes" },
  ]);
  setOnline(false);
  pass(minutes(3));
  expect(heard).toHaveLength(2);
  pass(5);
  expect(heard).toHaveLength(3);
});

test("a machine that is down speaks for everything on it", () => {
  setConnection(1, "failed");
  pass(30);
  state.alerts = [alert({ id: "app", source: "apps" })];
  pass(20);
  setOnline(false);
  pass(minutes(30));
  expect(heard).toEqual(["Home server is offline"]);

  // Its apps and its storage need a moment after it starts.
  setOnline(true);
  pass(minutes(2));
  setConnection(1, "connected");
  state.alerts = [];
  pass(minutes(20));
  expect(heard).toHaveLength(2);

  // What is still wrong after that counts.
  setOnline(false);
  pass(minutes(10));
  state.alerts = [alert()];
  setOnline(true);
  pass(minutes(20));
  expect(heard.slice(2)).toEqual([
    "Home server is offline",
    "A pool needs you",
    // It was offline twice in a short time, so this waits until it stays online.
    "over: Home server is back online after 10 minutes",
  ]);
});

test("other machines keep their voice during an outage", () => {
  setOnline(false);
  pass(minutes(5));
  state.alerts = [alert({ machineId: "cloud", source: "apps" })];
  pass(minutes(1));
  expect(heard).toEqual(["Home server is offline", "A pool needs you"]);
});

describe("with a home den", () => {
  const minutes = 60;
  function setHome(connected: boolean, machines = [home, "garage"]) {
    state.dens = {
      role: "main",
      home: {
        ...{ url: "https://home.den.example.com", appId: `${home}/home-den` },
        ...{ machineId: home, connected, machines },
      },
    };
  }
  function setLine(isUp: boolean) {
    setHome(isUp);
    setOnline(isUp);
    state.machines[2]!.online = isUp;
  }
  beforeEach(() => {
    state.machines.push({
      ...{ id: "garage", name: "Garage server", online: true },
      capabilities: [],
    });
    setHome(true);
    pass(60);
  });

  test("an outage of the line at home is one message, and so is its end", () => {
    setLine(false);
    pass(10 * minutes);
    expect(heard).toEqual(["Home is offline"]);
    expect(inbox.openProblems().map(({ key }) => key)).toEqual([homeKey]);
    setLine(true);
    pass(10 * minutes);
    expect(heard).toEqual([
      "Home is offline",
      "over: Home is back online after 10 minutes",
    ]);
  });

  test("one machine that is off isn't the whole home, also without the home den", () => {
    setOnline(false);
    setHome(false);
    pass(10 * minutes);
    expect(heard).toEqual(["Home server is offline"]);
  });

  test("a machine that was off before the outage isn't back because of it", () => {
    setOnline(false);
    pass(10 * minutes);
    setLine(false);
    pass(20 * minutes);
    setHome(true);
    state.machines[2]!.online = true;
    pass(20 * minutes);
    expect(heard).toEqual([
      "Home server is offline",
      "Home is offline",
      "over: Home is back online after 20 minutes",
    ]);
  });

  test("nobody hears that home is back while it's still away", () => {
    setLine(false);
    pass(10 * minutes);
    // The den has restarted, and knows nothing about them yet.
    for (const machine of state.machines) machine.online = null;
    pass(5 * minutes);
    expect(heard).toEqual(["Home is offline"]);
    // Somebody removes the home den, and the machines there stand for themselves.
    setLine(false);
    state.dens = { role: "main" };
    pass(10 * minutes);
    expect(heard).toEqual([
      "Home is offline",
      "Home server is offline",
      "Garage server is offline",
    ]);
    expect(inbox.openProblems().map(({ key }) => key)).not.toContain(homeKey);
  });

  test("a home den that is closed by a new login is news once", () => {
    setHome(false);
    Object.assign(state.dens, {
      home: {
        ...(state.dens as { home: object }).home,
        addAgain: "login-changed",
      },
    });
    pass(60);
    expect(heard).toEqual(["The home den has to be added again"]);
    setHome(true);
    pass(10 * minutes);
    expect(heard).toHaveLength(1);
    expect(inbox.openProblems()).toEqual([]);
  });

  test("a machine that stays off after the outage is news of its own", () => {
    setLine(false);
    pass(10 * minutes);
    setHome(true);
    setOnline(true);
    pass(10 * minutes);
    expect(heard).toEqual([
      "Home is offline",
      "over: Home is back online after 10 minutes",
      "Garage server is offline",
    ]);
  });
});

test("a connection that keeps failing counts, also while it tries again", () => {
  const connection = state.connections[0]!;
  for (let turn = 0; turn < 20; turn++) {
    connection.state = turn % 2 ? "connecting" : "failed";
    pass(15);
  }
  expect(heard).toEqual(["Couldn't load apps"]);
  connection.state = "connected";
  pass(minutes(1));
  expect(heard.slice(1)).toEqual([
    "(over: Loading apps works again after 5 minutes)",
  ]);
});

test("an alert is news when it starts, when it gets worse and when it is over", () => {
  state.alerts = [alert()];
  pass(20);
  expect(heard).toEqual([]);
  pass(20);
  expect(heard).toEqual(["A pool needs you"]);

  inbox.markAllRead();
  // The page that it leads to has the text.
  state.alerts = [alert({ title: "A pool lost a disk", text: "Disk sda." })];
  pass(20);
  expect(heard).toHaveLength(1);
  expect(page()).toMatchObject([{ title: "A pool lost a disk", read: true }]);
  expect(page()[0]!.text).toBeUndefined();

  state.alerts = [alert({ level: "critical", title: "A pool has failed" })];
  pass(5);
  expect(heard.slice(1)).toEqual(["A pool has failed"]);
  expect(page()).toMatchObject([{ source: "critical", read: false }]);

  // A driver that has lost its system can't say that an alert is over.
  setConnection(1, "failed");
  state.alerts = [];
  pass(minutes(2));
  setConnection(1, "connected");
  pass(20);
  expect(heard).toHaveLength(2);
  pass(20);
  expect(heard.slice(2)).toEqual(["(over: A pool has failed)"]);
  expect(page()).toMatchObject([{ read: true }]);
  expect(page()).toHaveLength(1);
});

test("a restart repeats nothing", () => {
  setOnline(false);
  state.alerts = [alert({ machineId: "cloud", source: "apps" })];
  pass(minutes(5));
  expect(heard).toHaveLength(2);

  // At first the den knows nothing.
  const { alerts } = state;
  watcher = newWatcher();
  setOnline(null);
  state.alerts = [];
  state.connections[0]!.state = "connecting";
  pass(minutes(1));
  setOnline(false);
  state.alerts = alerts;
  state.connections[0]!.state = "connected";
  pass(minutes(10));
  expect(heard).toHaveLength(2);
  expect(page()).toHaveLength(2);
});

/** A change that ends now. */
function operation(
  id: string,
  status: Operation["status"],
  seconds: number,
  kind: Operation["target"]["kind"] = "app",
): Operation {
  return {
    id,
    status,
    action: "update",
    title: `Update ${id}`,
    target: { kind, id, name: id },
    steps: [],
    startedAt: new Date(now - seconds * 1000).toISOString(),
    finishedAt: ["running", "interrupted"].includes(status)
      ? undefined
      : new Date(now).toISOString(),
    problem: ["running", "succeeded"].includes(status)
      ? undefined
      : "Look at the log.",
  };
}

test("only changes that took long or failed unseen are news, and only once", () => {
  now -= minutes(8 * 24 * 60) * 1000;
  const lastWeek = operation("last-week", "failed", 90);
  now = start;
  state.operations = [
    operation("quick", "succeeded", 10),
    operation("long", "succeeded", 200),
    operation("fails-at-once", "failed", 2),
    operation("fails-late", "failed", 90),
    operation("cut-off", "interrupted", 5),
    operation("not-wanted", "stopped", 200),
    lastWeek,
  ];
  pass(20);
  watcher = newWatcher();
  pass(20);
  expect(heard.toSorted()).toEqual([
    "Couldn't update fails-late",
    "Updating cut-off didn't finish",
    "long updated",
  ]);
  expect(page()).toHaveLength(4);
});

test("a change that is stuck is news once, and so is its end", () => {
  const app = "home-server/wiki";
  const seconds = 30 * 60 * 60;
  const running = operation(app, "running", seconds);
  state.operations = [running];
  pass(minutes(5));
  expect(heard).toEqual([]);
  running.problem = "This is taking longer than usual. Check Wiki.";
  pass(minutes(30));
  watcher = newWatcher();
  pass(minutes(30));
  expect(heard).toEqual([
    "Updating home-server/wiki is taking longer than usual",
  ]);
  expect(page()).toMatchObject([{ appId: app, read: false }]);
  expect(page()[0]).not.toHaveProperty("isOngoing");

  // Its end takes the place of that, however old the change is.
  state.operations = [operation(app, "interrupted", seconds)];
  pass(minutes(5));
  watcher = newWatcher();
  pass(minutes(5));
  expect(heard.slice(1)).toEqual(["Updating home-server/wiki didn't finish"]);
  expect(page()).toHaveLength(1);
});

test("a change that took longer than a day is still news when it ends", () => {
  const seconds = 30 * 60 * 60;
  state.operations = [
    operation("backup", "failed", seconds, "automation"),
    operation("copy", "succeeded", seconds, "automation"),
  ];
  pass(20);
  expect(heard.toSorted()).toEqual(["Couldn't update backup", "copy updated"]);
});

test("an automation that fails on its schedule is news, once per failure", () => {
  const run = (secondsAgo: number, succeeded = false) => ({
    at: new Date(now - secondsAgo * 1000).toISOString(),
    succeeded,
    problem: succeeded ? undefined : "The disk is full.",
  });
  const backup: Automation = { id: "backup", name: "Backup", running: false };
  const old = { ...backup, id: "old", lastRun: run(3 * 24 * 60 * 60) };
  state.automations = [{ ...backup, lastRun: run(60) }, old];
  pass(20);
  watcher = newWatcher();
  pass(minutes(10));
  expect(heard).toEqual(['Automation "Backup" failed']);
  expect(page()).toMatchObject([
    { source: "automations", level: "warning", text: "The disk is full." },
  ]);

  // The time of a run can be its start, and this one takes longer than a day.
  const started = run(0);
  state.automations = [{ ...backup, running: true, lastRun: run(0, true) }];
  pass(5);
  now += 30 * 60 * 60 * 1000;
  pass(5);
  state.automations = [{ ...backup, lastRun: started }];
  pass(minutes(5));
  expect(heard).toEqual([
    'Automation "Backup" failed',
    'Automation "Backup" failed',
  ]);
  // Like any news about the same thing, it takes the place of the last one.
  expect(page()).toMatchObject([{ at: started.at, read: false }]);

  state.automations = [{ ...backup, lastRun: run(0, true) }];
  pass(minutes(5));
  expect(heard).toHaveLength(2);
});

test("a run that was started here isn't told a second time as an automation", () => {
  const backup: Automation = { id: "backup", name: "Backup", running: false };
  state.operations = [operation("backup", "failed", 90, "automation")];
  const lastRun = { at: state.operations[0]!.startedAt, succeeded: false };
  state.automations = [{ ...backup, lastRun }];
  pass(minutes(5));
  expect(heard).toEqual(["Couldn't update backup"]);
  // The state only has the newest changes, so others push it out.
  history = state.operations;
  state.operations = [operation("quick", "succeeded", 10)];
  pass(minutes(5));
  watcher = newWatcher();
  pass(minutes(5));
  expect(heard).toHaveLength(1);

  // The next one failed on its schedule.
  lastRun.at = new Date(now).toISOString();
  pass(5);
  expect(heard.slice(1)).toEqual(['Automation "Backup" failed']);
});

test("a run that goes on after the den restarted is news when it fails", () => {
  const backup: Automation = { id: "backup", name: "Backup", running: true };
  const interrupted = operation("backup", "interrupted", 60, "automation");
  state.operations = [interrupted];
  state.automations = [backup];
  pass(minutes(10));
  expect(heard).toEqual(["Updating backup didn't finish"]);

  // The time of the run is its start, which was in SnakeDen.
  const lastRun = { at: interrupted.startedAt, succeeded: false };
  state.automations = [{ ...backup, running: false, lastRun }];
  pass(minutes(10));
  expect(heard.slice(1)).toEqual(['Automation "Backup" failed']);
});

test("an app that doesn't get well after a failed change is one cause", () => {
  const app = "home-server/wiki";
  const unhealthy = () =>
    alert({ source: "apps", appId: app, title: "Wiki isn't healthy" });
  // It is expected to be down for a while in the middle of a change.
  state.operations = [operation(app, "running", 0)];
  state.alerts = [unhealthy()];
  pass(minutes(2));
  expect(heard).toEqual([]);
  // The person watched it fail.
  state.operations = [operation(app, "failed", 10)];
  pass(minutes(10));
  expect(heard).toEqual([]);
  expect(page()).toHaveLength(2);

  // Later trouble has a cause of its own.
  state.alerts = [];
  pass(minutes(5));
  heard = [];
  state.alerts = [unhealthy()];
  pass(minutes(1));
  expect(heard).toEqual(["Wiki isn't healthy"]);
});

test("an app that is still unhealthy after a change that worked is news", () => {
  const app = "home-server/wiki";
  state.operations = [operation(app, "running", 0)];
  state.alerts = [alert({ source: "apps", appId: app })];
  pass(minutes(1));
  state.operations = [operation(app, "succeeded", 60)];
  pass(minutes(2));
  expect(heard).toEqual([]);
  pass(minutes(2));
  expect(heard).toEqual(["A pool needs you"]);
});

test("an app gets time to settle after a change that was over between two looks", () => {
  const app = "home-server/wiki";
  const older = operation(app, "succeeded", 3);
  pass(minutes(1));
  now += 4000;
  state.operations = [operation(app, "succeeded", 3), older];
  now -= 4000;
  state.alerts = [alert({ source: "apps", appId: app })];
  pass(minutes(2));
  expect(heard).toEqual([]);
  pass(minutes(2));
  expect(heard).toEqual(["A pool needs you"]);
});

test("a clock that gets set neither invents an outage nor hides one", () => {
  setOnline(false);
  pass(10);
  now += 60 * 60 * 1000;
  pass(10);
  setOnline(true);
  pass(10);
  expect(heard).toEqual([]);

  setOnline(false);
  pass(10);
  now -= 60 * 60 * 1000;
  pass(minutes(4));
  expect(heard).toEqual(["Home server is offline"]);
});

test("a change that failed while the clock was ahead explains no later alert", () => {
  const app = "home-server/wiki";
  now += minutes(60 * 24) * 1000;
  const failed = operation(app, "failed", 10);
  now = start;
  state.operations = [failed, operation(app, "succeeded", 10)];
  state.alerts = [
    alert({ source: "apps", appId: app, title: "Wiki isn't healthy" }),
  ];
  pass(minutes(10));
  expect(heard).toEqual(["Wiki isn't healthy"]);
});

test("a machine that never stays online long enough is news, but not each time", () => {
  state.alerts = [alert()];
  const flap = (hours: number) => {
    for (let turn = 0; turn < hours * 15; turn++) {
      setOnline(false);
      pass(90);
      setOnline(true);
      pass(150);
    }
  };
  flap(24);
  const told = [
    "Home server is offline",
    "over: Home server is back online after 2 minutes",
    "Home server is offline",
  ];
  expect(heard).toEqual(told);
  expect(page()[0]).toMatchObject({ title: "Home server is offline" });
  expect(page()[0]!.resolvedAt).toBeUndefined();

  pass(minutes(20));
  expect(heard.slice(3)).toEqual([
    "A pool needs you",
    "over: Home server is back online after 23 hours 22 minutes",
  ]);
});

test("trouble on a machine that came back again isn't kept until the machine is steady", () => {
  for (let turn = 0; turn < 2; turn++) {
    setOnline(false);
    pass(minutes(5));
    setOnline(true);
    pass(minutes(1));
  }
  heard = [];
  state.alerts = [alert({ level: "critical", title: "A pool has failed" })];
  pass(minutes(4));
  expect(heard).toEqual(["A pool has failed"]);
});

test("a machine that is gone for a moment again and again doesn't hide what is wrong on it", () => {
  const blip = () => {
    setOnline(false);
    pass(60);
    setOnline(true);
    pass(minutes(8));
  };
  setOnline(false);
  pass(minutes(5));
  setOnline(true);
  pass(minutes(5));
  setOnline(false);
  pass(minutes(5));
  heard = [];
  state.alerts = [alert({ level: "critical", title: "A pool has failed" })];
  for (let turn = 0; turn < 20; turn++) blip();
  expect(heard).toEqual(["A pool has failed"]);
});

test("a machine that restarts twice in a row is nobody's business", () => {
  for (let turn = 0; turn < 2; turn++) {
    setOnline(false);
    pass(90);
    setOnline(true);
    pass(60);
  }
  pass(minutes(20));
  expect(heard).toEqual([]);
});

test("a connection that works for seconds in between is still broken", () => {
  for (let turn = 0; turn < 20; turn++) {
    setConnection(0, "failed");
    pass(170);
    setConnection(0, "connected");
    pass(10);
  }
  expect(heard).toEqual(["Couldn't load apps"]);
});

test("an app that goes back and forth is told twice, and then once it is well for good", () => {
  for (let turn = 0; turn < 20; turn++) {
    state.alerts = [alert({ title: "Wiki isn't healthy" })];
    pass(90);
    state.alerts = [];
    pass(90);
  }
  const twice = [
    "Wiki isn't healthy",
    "(over: Wiki isn't healthy)",
    "Wiki isn't healthy",
  ];
  expect(heard).toEqual(twice);
  pass(minutes(10));
  expect(heard).toEqual([...twice, "(over: Wiki isn't healthy)"]);
});

test("the end of trouble that no device heard about stays in the inbox", () => {
  const app = "home-server/wiki";
  const unhealthy = alert({ source: "apps", appId: app });
  state.operations = [operation(app, "failed", 10)];
  state.alerts = [unhealthy];
  pass(minutes(5));
  state.alerts = [{ ...unhealthy, title: "Wiki is down" }];
  pass(minutes(1));
  expect(page()[0]).toMatchObject({ title: "Wiki is down" });
  expect(page()[0]).not.toHaveProperty("isUntold");
  state.alerts = [];
  pass(minutes(1));
  expect(page()[0]!.resolvedAt).toBeString();
  expect(heard).toEqual([]);

  // Once it gets worse, the devices know about it.
  state.alerts = [unhealthy];
  pass(minutes(1));
  state.alerts = [{ ...unhealthy, level: "critical" }];
  pass(minutes(1));
  state.alerts = [];
  pass(minutes(11));
  expect(heard).toEqual(["A pool needs you", "(over: A pool needs you)"]);
});

test("a failure that has no place in a full inbox changes nothing", () => {
  state.operations = [operation("wiki", "failed", 2)];
  pass(10);
  for (let count = 1; count <= mostEntries; count++) {
    inbox.save(
      {
        key: `topic:chat ${count}`,
        source: "topic:chat",
        level: "info",
        title: "Hello",
        at: now + count,
      },
      "none",
    );
  }
  changes = 0;
  pass(minutes(5));
  expect(changes).toBe(0);
});

test("the end of an alert can have a title of its own, but no guess", () => {
  const ends: string[] = [];
  inbox = new Inbox(openTestDatabase(), {
    changed: () => {},
    push: (entry) => {
      if (entry.resolvedAt) ends.push(pushMessage(entry, 0, true).title);
    },
  });
  watcher = newWatcher();
  const endTitle = "Home server is back on mains power";
  const title = "Home server has 3 minutes left on battery";
  const battery = alert({ id: "agent:home-server/ups/power", title, endTitle });
  const ups = { isLow: false, needsNewBattery: false };
  for (const [power, end] of [
    ["outlet", endTitle],
    // Its cable came off, so nobody knows whether there's power again.
    ["unknown", `Resolved: ${title}`],
  ] as const) {
    state.machines[0]!.ups = { ...ups, power: "battery" };
    state.alerts = [battery];
    pass(minutes(1));
    state.machines[0]!.ups = { ...ups, power };
    state.alerts = [];
    pass(minutes(40));
    expect(ends.at(-1)).toBe(end);
  }
  expect(ends).toHaveLength(2);
  expect(page()[0]).toMatchObject({ title, alertId: battery.id });
  expect(page()[0]).not.toHaveProperty("endTitle");
});
