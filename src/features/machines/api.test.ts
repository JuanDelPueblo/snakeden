import { expect, test } from "bun:test";
import type { Den } from "../../core/den.ts";
import { type Driver, Problem } from "../../core/drivers.ts";
import type { MachineCare } from "../../core/machine-care.ts";
import { Operations } from "../../core/operations.ts";
import { LiveState } from "../../core/state.ts";
import { openTestDatabase } from "../../core/test-database.ts";
import type { App, Machine, MachineSystem } from "../../core/types.ts";
import { machinesApi } from "./api.ts";

const system: MachineSystem = {
  name: "AlmaLinux",
  bootId: "boot",
  disks: [
    {
      id: "good",
      name: "sda",
      sizeBytes: 1,
      kind: "hdd",
      condition: "healthy",
      canTest: true,
    },
    {
      id: "busy",
      name: "sdb",
      sizeBytes: 1,
      kind: "hdd",
      condition: "healthy",
      canTest: true,
      selfTest: { length: "long", progress: 0 },
    },
    {
      id: "simple",
      name: "vda",
      sizeBytes: 1,
      kind: "unknown",
      condition: "unknown",
    },
  ],
  fileSystems: [],
  updates: {
    available: { id: "new", to: "2" },
    ...{ pausedAt: "2026-01-01T00:00:00Z", versions: ["20261212"] },
  },
  previous: { id: "old", name: "Old" },
  agentUpdate: true,
};
const app = (name: string, state: App["state"]): App => ({
  id: `garage/${name.toLowerCase()}`,
  machineId: "garage",
  name,
  state,
  services: [],
  links: [],
  updateAvailable: false,
  actions: [],
});

/** One den with the machine "Garage", and what its care was asked to do. */
function setUp(
  machine: Partial<Machine> = {},
  {
    apps = [],
    refusal,
    isKnown = true,
  }: { apps?: App[]; refusal?: Problem; isKnown?: boolean } = {},
) {
  const { canSetUpAgain, ...rest } = machine;
  const driver = { id: "apps", name: "Apps", changeApp() {} };
  const state = new LiveState(
    [{ id: "garage", name: "Garage", canSetUpAgain }],
    [driver as unknown as Driver],
  );
  if (isKnown) {
    state.report("apps", {
      connection: { state: "connected" },
      machines: [{ id: "garage", online: true, system, ...rest }],
      apps,
    });
  }
  const operations = new Operations(openTestDatabase(), state);
  const asked: unknown[][] = [];
  const care = new Proxy({} as MachineCare, {
    get:
      (_, name) =>
      (...args: unknown[]) => {
        if (refusal) throw refusal;
        asked.push([name, ...args.filter((one) => !isProgress(one))]);
        return name === "invite" ? { command: "run this" } : Promise.resolve();
      },
  });
  const api = machinesApi(care)({ state, operations } as Den);
  const post = async (path: string, body: unknown) => {
    const response = await api[`/api/machines/${path}`]!.POST!(
      new Request("http://den/", {
        method: "POST",
        body: JSON.stringify(body),
      }),
      undefined as never,
    );
    return response.status === 204 ? undefined : await response.json();
  };
  const refused = (path: string, body: object) =>
    post(path, { id: "garage", ...body }).then(
      () => "accepted",
      (error: Problem) => `${error.status} ${error.message}`,
    );
  return { post, refused, asked, operations, state };
}
const isProgress = (value: unknown) =>
  typeof value === "object" && value !== null && "step" in value;

const requests: [string, object][] = [
  ["updates/check", {}],
  ["updates/download", { seen: "new" }],
  ["restart", { seen: "boot", apps: [] }],
  ["disks/test", { disk: "good", length: "short" }],
  ["go-back", { seen: "old" }],
  ["go-back", { version: "20261212" }],
  ["updates/resume", {}],
  ["update-agent", {}],
];

test("every request reaches the machine with what the person saw", async () => {
  const expected = [
    ["findUpdates", "garage"],
    ["downloadUpdate", "garage", "new"],
    ["restart", "garage", "boot", ["garage/one"], undefined],
    ["testDisk", "garage", "good", "short"],
    ["goBack", "garage", "old"],
    ["switchTo", "garage", "20261212"],
    ["resumeUpdates", "garage"],
    ["updateAgent", "garage"],
    ["remove", "garage"],
  ];
  const all: [string, object][] = [...requests, ["remove", {}]];
  for (const [index, [path, body]] of all.entries()) {
    const { post, asked } = setUp();
    const more = path === "restart" ? { apps: ["garage/one"] } : {};
    const reply = await post(path, { id: "garage", ...body, ...more });
    expect(asked).toEqual([expected[index]!]);
    if (index !== 0 && index !== 3) {
      expect(reply).toMatchObject({
        status: "running",
        target: { kind: "machine", id: "garage", name: "Garage" },
      });
    }
  }
});

test("a machine can be expelled while its apps and a change on it run", async () => {
  const { post, refused, asked, operations } = setUp(
    {},
    { apps: [app("Evil", "running")] },
  );
  operations.start(
    {
      title: "Install the update on Garage",
      action: "install-update",
      target: { kind: "machine", id: "garage", name: "Garage" },
      timeoutMs: 60_000,
    },
    () => new Promise(() => {}),
  );
  expect(await refused("remove", {})).toStartWith("409 Evil still runs");
  await post("expel", { id: "garage" });
  expect(asked).toEqual([["expel", "garage"]]);
  const refusal = new Problem("Garage is locked out.", 502);
  expect(await setUp({}, { refusal }).refused("expel", {})).toBe(
    "502 Garage is locked out.",
  );
});

test("a change says in its title what it does", async () => {
  const titles: string[] = [];
  for (const [path, body] of [
    ...requests.filter(([path]) => !/check|test/.test(path)),
    ["remove", {}] as const,
  ]) {
    const { post } = setUp();
    titles.push((await post(path, { id: "garage", ...body })).title);
  }
  expect(titles).toEqual([
    "Download the update for Garage",
    "Restart Garage",
    "Go back to an older system on Garage",
    "Go back to an older system on Garage",
    "Resume the updates of Garage",
    "Update SnakeDen's program on Garage",
    "Remove Garage",
  ]);
});

test("nothing is asked of a machine that can't do it now", async () => {
  for (const [path, body] of requests) {
    const gone = await setUp().refused(path, { ...body, id: "none" });
    expect(gone).toBe("404 This machine doesn't exist anymore.");
    expect(await setUp({ online: false }).refused(path, body)).toBe(
      "409 Garage is offline. Turn it on and try again.",
    );
    expect(await setUp({ system: undefined }).refused(path, body)).toBe(
      "409 Garage hasn't answered yet. Try again in a moment.",
    );
    const bare = setUp({ system: undefined, canSetUpAgain: true });
    expect(await bare.refused(path, body)).toStartWith("409 Garage has to be");
    const copied = setUp({ system: { ...system, problem: "Two copies." } });
    // Looking changes nothing.
    expect(await copied.refused(path, body)).toBe(
      path === "updates/check" ? "accepted" : "409 Two copies.",
    );
  }
});

test("a machine isn't asked for what it doesn't have", async () => {
  const { updates: _, previous: _p, agentUpdate: _h, ...plain } = system;
  const bare = setUp({ system: plain });
  expect(await bare.refused("updates/download", { seen: "x" })).toStartWith(
    "409 Garage has no update",
  );
  expect(await bare.refused("go-back", { seen: "x" })).toStartWith(
    "409 Garage has no previous system",
  );
  expect(await bare.refused("go-back", { version: "20261212" })).toStartWith(
    "409 This version isn't there anymore.",
  );
  expect(await bare.refused("updates/resume", {})).toBe(
    "409 The updates of Garage aren't paused.",
  );
  expect(await bare.refused("update-agent", {})).toEndWith("is up to date.");
  const upToDate = setUp({
    system: { ...plain, updates: { checkedAt: "2026-01-01T00:00:00Z" } },
  });
  expect(await upToDate.refused("updates/download", { seen: "x" })).toStartWith(
    "409",
  );

  const test = (disk: string) =>
    bare.refused("disks/test", { disk, length: "long" });
  expect(await test("none")).toBe("404 This disk isn't in Garage anymore.");
  expect(await test("simple")).toBe("409 Disk vda can't test itself.");
  expect(await test("busy")).toStartWith("409 Disk sdb is still being tested.");
  expect(bare.asked).toEqual([]);
});

test("a restart can bring the update that the person saw", async () => {
  const { post, asked } = setUp();
  const body = { id: "garage", seen: "boot", apps: [], update: "new" };
  expect(await post("restart", body)).toMatchObject({
    title: "Install the update and restart Garage",
    action: "restart",
    installsUpdate: true,
  });
  expect(asked).toEqual([["restart", "garage", "boot", [], "new"]]);
});

test("a request without what the person saw is refused", async () => {
  const { refused, asked } = setUp();
  for (const [path, body] of [
    ["updates/download", {}],
    ["updates/download", { seen: 1 }],
    ["go-back", {}],
    ["restart", { seen: "boot", apps: [], update: 1 }],
    ["restart", { apps: [] }],
    ["restart", { seen: "boot" }],
    ["restart", { seen: "boot", apps: "garage/one" }],
    ["restart", { seen: "boot", apps: [1] }],
    ["restart", { seen: "boot", apps: Array(1001).fill("x") }],
    ["disks/test", { length: "short" }],
    ["disks/test", { disk: "good", length: "forever" }],
  ] as const) {
    expect(await refused(path, body)).toStartWith("400");
  }
  expect(asked).toEqual([]);
});

test("a picture that is out of date ends the change with the reason", async () => {
  const refusal = new Problem("Another update has come out.", 409);
  const { post, state } = setUp({}, { refusal });
  await post("updates/download", { id: "garage", seen: "older" });
  await Bun.sleep(1);
  expect(state.read().operations[0]).toMatchObject({
    status: "failed",
    problem: refusal.message,
  });
});

test("only one change at a time runs on a machine and what is on it", async () => {
  const { refused, operations } = setUp();
  const begin = (kind: "app" | "machine", id: string) =>
    operations.start(
      {
        title: "Update One",
        action: "update",
        target: { kind, id, name: "One" },
        timeoutMs: 1000,
      },
      () => new Promise(() => {}),
    );
  begin("app", "garage-2/one");
  begin("app", "garage/one");
  const restart = { seen: "boot", apps: [] };
  expect(await refused("restart", restart)).toBe(
    `409 "Update One" is still running. Try again when it's done.`,
  );
  begin("machine", "garage");
  expect(await refused("go-back", { seen: "old" })).toStartWith("409");
});

test("a machine is removed only when nothing can still run there", async () => {
  const apps = [app("One", "running"), app("Two", "unknown")];
  const remove = (machine: Partial<Machine>, more = {}) =>
    setUp(machine, more).refused("remove", {});
  expect(await remove({}, { apps })).toBe(
    "409 One and Two still run on Garage. Stop them and try again.",
  );
  expect(await remove({}, { apps: [apps[0]] })).toBe(
    "409 One still runs on Garage. Stop it and try again.",
  );
  expect(await remove({}, { apps: [app("One", "stopped")] })).toBe("accepted");
  expect(await remove({ online: false }, { apps })).toBe("accepted");
  // Nobody knows yet which apps there are.
  expect(await remove({}, { isKnown: false })).toStartWith("503");
});

test("an invitation needs a name that people and addresses can use", async () => {
  const { post, asked } = setUp();
  const invite = (body: object) =>
    post("invite", body).then(
      () => "accepted",
      (error: Problem) => error.message,
    );
  expect(await invite({ name: "  Attic server " })).toBe("accepted");
  expect(asked).toEqual([["invite", { name: "Attic server" }]]);
  expect(await invite({})).toBe("Give the machine a name.");
  expect(await invite({ name: "  " })).toBe("Give the machine a name.");
  expect(await invite({ name: 7 })).toBe("Give the machine a name.");
  expect(await invite({ name: "x".repeat(61) })).toContain("at most");
  expect(await invite({ name: "日本" })).toContain("needs a letter");
  expect(await invite({ name: "Add" })).toBe("Choose another name.");
  expect(await invite({ id: "none" })).toContain("doesn't exist");
  expect(await invite({ id: "garage" })).toBe("Garage is already set up.");
  expect(asked).toHaveLength(1);

  const silent = setUp({ canSetUpAgain: true });
  await silent.post("invite", { id: "garage" });
  expect(silent.asked).toEqual([["invite", { id: "garage" }]]);
});

test("updates of Debian are installed only where some wait", async () => {
  const { refused } = setUp();
  const path = "updates/install";
  expect(await refused(path, { seen: "a" })).toBe(
    "409 Garage has no updates waiting.",
  );
  const waiting = [{ name: "bash", from: "1", to: "2" }];
  const debian = { id: "a", waiting, count: 1, canInstall: true as const };
  const { post, asked } = setUp({ system: { ...system, updates: { debian } } });
  expect(await post(path, { id: "garage", seen: "a" })).toMatchObject({
    title: "Install updates on Garage",
  });
  expect(asked).toEqual([["installUpdates", "garage", "a"]]);
});
