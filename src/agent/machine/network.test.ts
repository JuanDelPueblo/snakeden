import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Memory } from "./memory.ts";
import { networkProfiles } from "./network.ts";
import { TestMachine } from "./test-machine.ts";

let machine: TestMachine;
const toml = (address: string, more = 'bridge = "br0"') => `
[network]
address = "${address}/24"
gateway = "192.0.2.1"
dns = ["192.0.2.1", "2001:db8::53"]
${more}
`;
beforeEach(() => {
  machine = new TestMachine();
  machine.toml = toml("192.0.2.10");
});
afterEach(() => machine.remove());

const filesIn = (base: "etc" | "run") => {
  try {
    return readdirSync(
      join(machine.paths[base], "NetworkManager/system-connections"),
    ).sort();
  } catch {
    return [];
  }
};
const apply = async (settings = machine.settings()) =>
  await settings.apply((await settings.look()).id);

test("a bridge has the address, and the card is behind it", () => {
  const [main, port] = networkProfiles(
    {
      address: "192.0.2.10/24",
      gateway: "192.0.2.1",
      dns: ["192.0.2.1", "2001:db8::53"],
      bridge: "br0",
      nicOffload: false,
    },
    "02:00:00:00:00:0a",
  );
  expect(main!.content)
    .toBe(`# SnakeDen writes this file from machine.toml. Changes made here get lost.
[connection]
uuid=${main!.uuid}
id=snakeden-lan
type=bridge
autoconnect-priority=100
interface-name=br0
autoconnect-ports=1

[bridge]
mac-address=02:00:00:00:00:0A
stp=false

[ipv4]
method=manual
address1=192.0.2.10/24
gateway=192.0.2.1
dns=192.0.2.1;

[ipv6]
method=auto
dns=2001:db8::53;
`);
  expect(port!.content)
    .toBe(`# SnakeDen writes this file from machine.toml. Changes made here get lost.
[connection]
uuid=${port!.uuid}
id=snakeden-lan-port
type=ethernet
autoconnect-priority=100
controller=${main!.uuid}
port-type=bridge

[ethernet]
mac-address=02:00:00:00:00:0A

[ethtool]
feature-tso=false
feature-gso=false
feature-gro=false
`);
  expect(main!.uuid).toMatch(/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
});

test("new settings stay when the den was reached with them, and the old ones go", async () => {
  expect((await apply()).failed).toEqual([]);
  const first = filesIn("etc");
  expect(first).toHaveLength(2);
  expect(filesIn("run")).toEqual([]);

  machine.toml = toml("192.0.2.20", "");
  const settings = machine.settings();
  expect((await settings.look()).changes[0]?.warning).toContain("come back");
  expect((await apply(settings)).failed).toEqual([]);
  expect(filesIn("etc")).toHaveLength(1);
  expect(first).not.toContain(filesIn("etc")[0]!);
  expect((await settings.look()).changes).toEqual([]);
});

test("the old settings come back when the den can't be reached", async () => {
  await apply();
  const before = [filesIn("etc"), machine.activeProfiles];
  machine.toml = toml("192.0.2.99");
  machine.isDenThere = false;
  const { failed } = await apply();
  expect(failed).toEqual([
    {
      topic: "network",
      title: "Change the network",
      problem:
        "SnakeDen can't be reached with the new settings. The old settings are back.",
    },
  ]);
  expect([filesIn("etc"), machine.activeProfiles]).toEqual(before);
  expect(filesIn("run")).toEqual([]);
  // Nobody tries them again without a person.
  machine.isDenThere = true;
  expect(await machine.settings().repair()).toEqual({ done: [], failed: [] });
});

test("the den counts as reached only with the new settings", async () => {
  // NetworkManager was faster, and what answers now are the old ones.
  const settings = machine.settings({
    reachDen: async () => {
      machine.goBackAlone();
      return true;
    },
  });
  const { failed } = await apply(settings);
  expect(failed[0]?.problem).toStartWith(
    "The new settings took too long to work.",
  );
  expect(machine.activeProfiles).toEqual(["installed"]);
  expect([filesIn("run"), filesIn("etc")]).toEqual([[], []]);
});

test("nothing is tried when there is no way back", async () => {
  machine.broken.set("busctl", "Failed to connect to bus");
  const { failed } = await apply();
  expect(failed[0]?.problem).toStartWith(
    "Couldn't remember the network as it is, so it stays so.",
  );
  expect(machine.activeProfiles).toEqual(["installed"]);
  expect([filesIn("run"), filesIn("etc")]).toEqual([[], []]);
});

test("a restart right after the new settings were written keeps them", async () => {
  await apply();
  const old = filesIn("etc");
  machine.toml = toml("192.0.2.20");
  const settings = machine.settings();
  const { id } = await settings.look();
  // Remember, load, connect twice, tell Docker, forget what was remembered, and read the files again.
  const death = machine.killAtChange(6, "before");
  void settings.apply(id);
  await death;
  expect(machine.calls.at(-1)).toBe("nmcli connection reload");
  machine.reviveAfterKill();
  machine.reboot();
  expect(await machine.settings().recover()).toEqual({
    ...{ done: ["Change the network"], failed: [] },
  });
  expect(filesIn("etc")).toHaveLength(2);
  expect(filesIn("etc")).not.toEqual(old);
  expect((await machine.settings().look()).changes).toEqual([]);
});

test("a part of the new settings is taken away after a restart", async () => {
  await apply();
  const old = filesIn("etc");
  const folder = join(machine.paths.etc, "NetworkManager/system-connections");
  const memory = new Memory(machine.paths.data);
  const files = [
    "snakeden-lan-port-new.nmconnection",
    "snakeden-lan-new.nmconnection",
  ];
  memory.update({
    trial: { phase: "proven", card: "02:00:00:00:00:01", files, ports: [] },
  });
  writeFileSync(
    join(folder, files[0]!),
    "# SnakeDen writes this file\nuuid=1\n",
  );
  machine.reboot();
  await machine.settings().recover();
  expect(filesIn("etc")).toEqual(old);
  expect(memory.read().trial).toBeUndefined();
});

test("the settings of a person stay where they are", async () => {
  const folder = join(machine.paths.etc, "NetworkManager/system-connections");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "mine.nmconnection"), "[connection]\nuuid=mine\n");
  await apply();
  expect(filesIn("etc")).toContain("mine.nmconnection");
});

test("the network stays as it is when no card leads out", async () => {
  machine.broken.set("ip", "no");
  const { problems, changes } = await machine.settings().look();
  expect(changes).toEqual([]);
  expect(problems[0]?.text).toContain("Couldn't find the network card");
});

test("VMs are on the bridge again, whether the new settings stay or not", async () => {
  await apply();
  machine.ports.set("tap1", { bridge: "br0" });
  const bridge = () => machine.ports.get("tap1")?.bridge;
  machine.toml = toml("192.0.2.20");
  expect((await apply()).failed).toEqual([]);
  expect(bridge()).toBe("br0");

  machine.toml = toml("192.0.2.30");
  machine.isDenThere = false;
  expect((await apply()).failed).toHaveLength(1);
  expect(bridge()).toBe("br0");

  // The agent is killed, and NetworkManager goes back alone.
  machine.isDenThere = true;
  const settings = machine.settings();
  const { id } = await settings.look();
  const death = machine.killAtChange(3, "after");
  void settings.apply(id);
  await death;
  machine.reviveAfterKill();
  machine.goBackAlone();
  expect(bridge()).toBeUndefined();
  const { failed } = await machine.settings().recover();
  expect(failed).toMatchObject([
    { topic: "network", title: "Change the network" },
  ]);
  expect(bridge()).toBe("br0");
});

test("a den that answers proves nothing while the router doesn't", async () => {
  await apply();
  machine.toml = toml("192.0.2.20").replace(
    'gateway = "192.0.2.1"',
    'gateway = "192.0.2.9"',
  );
  const { failed } = await apply();
  expect(failed[0]?.problem).toBe(
    "The router 192.0.2.9 doesn't answer with the new settings. The old settings are back.",
  );
  // One that never answers can't prove anything.
  machine.answering = () => false;
  expect((await apply()).failed).toEqual([]);
});
