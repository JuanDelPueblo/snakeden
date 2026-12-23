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
  name: "Debian",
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
  updates: { id: "list", count: 1, securityCount: 0, items: [] },
  previous: { id: "old", name: "Old" },
  helperUpdate: true,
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
  const { joined, canGetHelper, canGetApps, ...rest } = machine;
  const driver = { id: "apps", name: "Apps", changeApp() {} };
  const state = new LiveState(
    [{ id: "garage", name: "Garage", joined, canGetHelper, canGetApps }],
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
      async (...args: unknown[]) => {
        if (refusal) throw refusal;
        asked.push([name, ...args.filter((one) => !isProgress(one))]);
        return name === "invite" ? { command: "run this" } : undefined;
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
  ["updates/install", { seen: "list" }],
  ["restart", { seen: "boot", apps: [] }],
  ["disks/test", { disk: "good", length: "short" }],
  ["go-back", { seen: "old" }],
  ["update-helper", {}],
];

test("every request reaches the machine with what the person saw", async () => {
  const expected = [
    ["findUpdates", "garage"],
    ["installUpdates", "garage", "list"],
    ["restart", "garage", "boot", ["garage/one"]],
    ["testDisk", "garage", "good", "short"],
    ["goBack", "garage", "old"],
    ["updateHelper", "garage"],
    ["remove", "garage"],
  ];
  const all: [string, object][] = [...requests, ["remove", {}]];
  for (const [index, [path, body]] of all.entries()) {
    const { post, asked } = setUp({ joined: true });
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
    { joined: true },
    { apps: [app("Evil", "running")] },
  );
  operations.start(
    {
      title: "Install updates on Garage",
      action: "install-updates",
      target: { kind: "machine", id: "garage", name: "Garage" },
      timeoutMs: 60_000,
    },
    () => new Promise(() => {}),
  );
  expect(await refused("remove", {})).toStartWith("409 Evil still runs");
  await post("expel", { id: "garage" });
  expect(asked).toEqual([["expel", "garage"]]);
  const refusal = new Problem("Garage is locked out.", 502);
  expect(await setUp({ joined: true }, { refusal }).refused("expel", {})).toBe(
    "502 Garage is locked out.",
  );
});

test("a change says in its title what it does", async () => {
  const titles: string[] = [];
  for (const [path, body] of [
    ...requests.filter(([path]) => !/check|test/.test(path)),
    ["remove", {}] as const,
  ]) {
    const { post } = setUp({ joined: true });
    titles.push((await post(path, { id: "garage", ...body })).title);
  }
  expect(titles).toEqual([
    "Install updates on Garage",
    "Restart Garage",
    "Go back to the previous system on Garage",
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
    const bare = setUp({ system: undefined, canGetHelper: true });
    expect(await bare.refused(path, body)).toStartWith("409 Garage isn't set");
    const copied = setUp({ system: { ...system, problem: "Two copies." } });
    // Looking changes nothing.
    expect(await copied.refused(path, body)).toBe(
      path === "updates/check" ? "accepted" : "409 Two copies.",
    );
  }
});

test("a machine isn't asked for what it doesn't have", async () => {
  const { updates: _, previous: _p, helperUpdate: _h, ...plain } = system;
  const bare = setUp({ system: plain });
  expect(await bare.refused("updates/install", { seen: "x" })).toStartWith(
    "409 Garage has no updates",
  );
  expect(await bare.refused("go-back", { seen: "x" })).toStartWith(
    "409 Garage has no previous system",
  );
  expect(await bare.refused("update-helper", {})).toEndWith("is up to date.");
  const upToDate = setUp({
    system: { ...plain, updates: { ...system.updates!, count: 0 } },
  });
  expect(await upToDate.refused("updates/install", { seen: "x" })).toStartWith(
    "409",
  );

  const test = (disk: string) =>
    bare.refused("disks/test", { disk, length: "long" });
  expect(await test("none")).toBe("404 This disk isn't in Garage anymore.");
  expect(await test("simple")).toBe("409 Disk vda can't test itself.");
  expect(await test("busy")).toStartWith("409 Disk sdb is still being tested.");
  expect(bare.asked).toEqual([]);
});

test("a request without what the person saw is refused", async () => {
  const { refused, asked } = setUp();
  for (const [path, body] of [
    ["updates/install", {}],
    ["updates/install", { seen: 1 }],
    ["go-back", {}],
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
  const refusal = new Problem("There are other updates by now.", 409);
  const { post, state } = setUp({}, { refusal });
  await post("updates/install", { id: "garage", seen: "older" });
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
    setUp({ joined: true, ...machine }, more).refused("remove", {});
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
  expect(await remove({ joined: undefined })).toStartWith(
    "409 Garage is in the machine list file.",
  );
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
  expect(await invite({ id: "garage" })).toBe("Garage can't be set up here.");
  expect(asked).toHaveLength(1);

  const listed = setUp({ canGetHelper: true, system: undefined });
  await listed.post("invite", { id: "garage" });
  expect(listed.asked).toEqual([["invite", { id: "garage" }]]);
  const withoutApps = setUp({ canGetApps: true, joined: true });
  await withoutApps.post("invite", { id: "garage" });
  expect(withoutApps.asked).toEqual([["invite", { id: "garage" }]]);
});

test("a machine isn't taken away from an app that is being changed", async () => {
  const running = {
    title: "Install Photos",
    action: "install",
    target: { kind: "app" as const, id: "garage/photos", name: "Photos" },
    timeoutMs: 1e6,
  };
  const { refused, operations, asked } = setUp({ joined: true });
  operations.start(running, () => new Promise(() => {}));
  const busy = `409 "Install Photos" is still running. Try again when it's done.`;
  expect(await refused("remove", {})).toBe(busy);
  expect(await refused("restart", { seen: "boot", apps: [] })).toBe(busy);
  // It can bring a new Docker, which stops everything for a moment.
  expect(await refused("updates/install", { seen: "list" })).toBe(busy);
  expect(asked).toEqual([]);
  // This one only counts after a restart.
  expect(await refused("go-back", { seen: "old" })).toBe("accepted");
});

test("a machine stays while something on it isn't finished", async () => {
  const left = (state: "unfinished" | "removing" | "kept", online = true) => {
    const den = setUp({ joined: true, online });
    den.state.setRecords({
      installs: [
        {
          id: "garage/photos",
          machineId: "garage",
          name: "Photos",
          state,
          has: [],
          since: "",
        },
      ],
      undo: new Map(),
      blocked: new Map(),
      dataBytes: new Map(),
      held: new Map(),
      goingBack: new Set(),
      firstSteps: new Map(),
    });
    return den.refused("remove", {});
  };
  expect(await left("unfinished")).toBe(
    "409 The install of Photos on Garage isn't finished. Finish it first, or remove the app.",
  );
  expect(await left("removing")).toBe(
    "409 The removal of Photos on Garage isn't finished. Finish it first.",
  );
  // The question before says that this stays.
  expect(await left("kept")).toBe("accepted");
  expect(await left("unfinished", false)).toBe("accepted");
});
