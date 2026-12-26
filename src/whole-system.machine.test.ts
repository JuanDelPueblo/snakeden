import { afterAll, beforeAll, expect, test } from "bun:test";
import type { DenState, Operation } from "./core/types.ts";
import { machineId, wholeSystem, type WholeSystem } from "./whole-system.ts";

const toml = `pools = ["tank"]
[network]
address = "192.0.2.10/24"
gateway = "192.0.2.1"
dns = []
bridge = "br0"
[ups]
shutdown_after = 300
[[group]]
name = "family"
gid = 1000
[[user]]
name = "sam"
uid = 1000
groups = ["family"]
[[snapshots]]
dataset = "tank/photos"
schedule = "0 3 * * *"
keep = 28
[[export]]
path = "/mnt/tank/photos"
client = "192.0.2.20"
user = "sam"
[[vm]]
name = "dev"
cpus = 4
memory = "16GiB"
disk = "tank/vms/dev"
mac = "02:00:00:12:34:56"
`;
const wiki = `services:
  web:
    image: wiki:1.0.0
    restart: unless-stopped
`;
const good =
  "ups.status: OL\nbattery.charge: 100\ndevice.model: Back-UPS 700\n";

let system: WholeSystem;
beforeAll(async () => {
  system = await wholeSystem({
    [`${machineId}/machine.toml`]: toml,
    [`${machineId}/wiki/compose.yaml`]: wiki,
  });
  await system.join();
  system.pretend({ ups: good });
  system.startAgent();
}, 20_000);
afterAll(() => system.stop());

const titles = ({ alerts }: DenState) => alerts.map(({ title }) => title);
const steps = ({ steps }: Operation) => steps.map(({ title }) => title);

test("what Git has for the machine is applied before the apps", async () => {
  const source = await system.until(
    ({ configSources: [one] }) =>
      one?.changes.some(({ kind }) => kind === "machine") &&
      one.changes.some(({ kind }) => kind === "add") &&
      one,
    "the changes in Git",
  );
  expect(source.changes[0]!.kind).toBe("machine");
  const network = source.changes.find(
    ({ title }) => title === "Change the network",
  );
  expect(network).toMatchObject({
    details: [
      "The address is 192.0.2.10/24, and the router 192.0.2.1.",
      "VMs connect to the bridge br0.",
    ],
    warning: expect.stringContaining("away for a moment"),
  });

  // Somebody who has seen less doesn't agree to all of it.
  const all = await system.applyAll();
  const seen = (all.seen as unknown[]).slice(1);
  await expect(
    system.change("/api/config/apply", { ...all, seen }),
  ).rejects.toThrow("Git has other changes by now.");

  const done = await system.change("/api/config/apply", all);
  expect(done).toMatchObject({ status: "succeeded" });
  expect(steps(done).at(-1)).toBe("Adding Wiki");
  expect(steps(done)).toContain("Changing Home server");
  const { configSources } = await system.read();
  expect(configSources[0]!.changes).toEqual([]);
}, 40_000);

test("the machine shows what it does for others", async () => {
  const { machines, shares, snapshots, vms } = await system.until(
    (state) => (state.snapshots[0]?.lastAt ? state : undefined),
    "the first saved state",
  );
  expect(machines[0]).toMatchObject({
    capabilities: ["apps", "storage", "vms"],
    ups: { name: "Back-UPS 700", power: "outlet", charge: 100 },
  });
  expect(shares).toEqual([
    {
      ...{ id: `${machineId}/export /mnt/tank/photos 192.0.2.20`, machineId },
      ...{ path: "/mnt/tank/photos", clients: ["192.0.2.20"] },
      writers: ["192.0.2.20"],
    },
  ]);
  expect(snapshots).toMatchObject([
    { folder: "tank/photos", schedule: "Every day at 03:00", keep: 28 },
  ]);
  expect(vms).toEqual([
    {
      ...{ id: `${machineId}/dev`, machineId, name: "dev", state: "running" },
      ...{ cpus: 4, memoryBytes: 16 * 2 ** 30, startsWithMachine: true },
      ...{ actions: ["stop", "restart"], states: [], disk: "tank/vms/dev" },
      network: {
        cards: [
          {
            ...{ name: "lan", mac: "02:00:00:12:34:56", network: "br0" },
            ...{ isHome: true, isUp: true, addresses: [] },
          },
        ],
        ...{ others: [], hasTools: false },
      },
    },
  ]);
});

test("a VM is shut down and started", async () => {
  const change = (action: string) =>
    system.change("/api/vms/action", { id: `${machineId}/dev`, action });
  const stopped = await change("stop");
  expect(stopped).toMatchObject({ status: "succeeded" });
  expect(steps(stopped)).toEqual(["Shutting down"]);
  expect((await system.read()).vms[0]).toMatchObject({
    ...{ state: "stopped", actions: ["start"] },
  });
  expect(await change("start")).toMatchObject({ status: "succeeded" });
  expect((await system.read()).vms[0]!.state).toBe("running");
}, 30_000);

/** Begins a change, and lets it end under the next den. */
async function acrossDens(path: string, body: unknown): Promise<Operation> {
  const goOn = system.holdMachine();
  try {
    const id = await system.begin(path, body);
    await system.untilJobRuns();
    await system.stopDen();
    await system.startDen();
    goOn();
    return await system.endOf(id);
  } finally {
    goOn();
  }
}
async function changesInGit(kinds: string[]) {
  await system.post("/api/config/check", { id: `agent:${machineId}` });
  await system.until(
    ({ configSources: [one] }) =>
      one?.changes.map(({ kind }) => kind).join() === kinds.join(),
    `${kinds.join()} in Git`,
  );
}

test("the next den goes on with what the machine does, and says what is left", async () => {
  const vm = `${machineId}/dev`;
  const act = (action: string) =>
    acrossDens("/api/vms/action", { id: vm, action });
  const stopped = await act("stop");
  expect(stopped).toMatchObject({ status: "succeeded" });
  expect(steps(stopped)).toEqual(["Shutting down"]);
  expect(await act("start")).toMatchObject({ status: "succeeded" });

  const file = `${machineId}/machine.toml`;
  await system.github.push("main", { [file]: toml.replace("28", "27") });
  await changesInGit(["machine"]);
  const alone = await acrossDens("/api/config/apply", await system.applyAll());
  expect(alone).toMatchObject({ status: "succeeded" });
  expect(steps(alone)[1]).toBe("Changing Home server");

  await system.github.push("main", {
    ...{
      [file]: toml,
      [`${machineId}/wiki/compose.yaml`]: `${wiki}    init: true\n`,
    },
  });
  await changesInGit(["machine", "change"]);
  const half = await acrossDens("/api/config/apply", await system.applyAll());
  expect(half.status).toBe("failed");
  expect(half.problem).toStartWith("SnakeDen restarted before this was done.");
  await changesInGit(["change"]);
  const rest = await system.change(
    "/api/config/apply",
    await system.applyAll(),
  );
  expect(rest).toMatchObject({ status: "succeeded" });
  await changesInGit([]);
}, 60_000);

test("a power failure and a missing pool are alerts, and go away again", async () => {
  system.pretend({
    ...{ ups: "ups.status: OB LB RB\nbattery.runtime: 60\n", hasPool: false },
  });
  const state = await system.until(
    (state) =>
      titles(state).length >= 3 && state.shares[0]?.problem ? state : undefined,
    "the alerts",
  );
  // The share that is on the pool has the same cause.
  expect(titles(state).toSorted()).toEqual([
    "Home server is about to shut down on low battery",
    "Home server · Pool tank is missing",
    "The UPS of Home server needs a new battery",
  ]);
  expect(state.pools).toMatchObject([{ name: "tank", condition: "failed" }]);
  system.pretend({ ups: good });
  await system.until(
    (state) => titles(state).length === 0 && !state.shares[0]?.problem && state,
    "the end of the alerts",
  );
}, 30_000);

test("a change of the network that cuts off the den is taken back", async () => {
  system.pretend({ ups: good, isDenThere: false });
  await system.github.push("main", {
    [`${machineId}/machine.toml`]: toml.replace(
      "192.0.2.10/24",
      "192.0.2.99/24",
    ),
  });
  const failed = await system.change(
    "/api/config/apply",
    await system.applyAll(),
  );
  expect(failed.status).toBe("failed");
  expect(failed.problem).toContain("The old settings are back.");
  const { machines, configSources } = await system.read();
  expect(machines[0]!.failedChanges?.changes).toMatchObject([
    { title: "Change the network" },
  ]);
  expect(configSources[0]!.changes[0]!.problem).toStartWith(
    "Went wrong before.",
  );
}, 40_000);

test("an agent that is killed knows the machine again when it's back", async () => {
  await system.killAgent();
  system.pretend({ ups: good.replace("100", "77"), isDenThere: false });
  system.startAgent();
  // Nobody tries the network again without a person.
  const { failedChanges } = await system.until(
    ({ machines: [one], configSources: [source] }) =>
      one?.ups?.charge === 77 &&
      source!.changes.some(({ title }) => title === "Change the network") &&
      one,
    "what the new process says",
  );
  expect(failedChanges).toBeDefined();
}, 30_000);

test("after a power cut, one alert says what came back, and a restart gives none", async () => {
  const outages = (state: DenState) =>
    state.alerts.filter(({ title }) => title.endsWith("after an outage"));
  expect(outages(await system.read())).toEqual([]);
  await system.cutPower();
  system.startAgent();
  const [alert] = await system.until((state) => {
    const found = outages(state);
    return found.length > 0 && found;
  }, "the alert");
  expect(alert!.text).toStartWith(
    "The machine had gone off without shutting down",
  );
  // The pretend Incus forgets its VMs, so this one is really gone.
  expect(alert!.title).toBe(
    "The VM dev on Home server didn't come back after an outage",
  );
}, 30_000);
