import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { TestMachine } from "./test-machine.ts";
import type { MachineResult } from "./types.ts";

const full = `
ports = ["22/tcp"]
pools = ["tank"]

[network]
address = "192.0.2.10/24"
gateway = "192.0.2.1"
dns = ["192.0.2.1"]
bridge = "br0"
nic_offload = false

[ups]
shutdown_after = 300

[[group]]
name = "family"
gid = 1000

[[group]]
name = "media"
gid = 1100

[[user]]
name = "sam"
uid = 1000
groups = ["family", "media"]

[[snapshots]]
dataset = "tank/photos"
schedule = "0 3 * * *"
keep = 2

[[share]]
name = "Photos"
path = "/mnt/tank/photos"
users = ["sam"]
writable = true

[[export]]
path = "/mnt/tank/projects"
client = "192.0.2.20"
user = "sam"

[[vm]]
name = "dev"
cpus = 4
memory = "16GiB"
disk = "tank/vms/dev"
from = "tank/old/dev@move"
mac = "02:00:00:12:34:56"
`;

let machine: TestMachine;
beforeEach(() => {
  machine = new TestMachine();
  fill(machine);
});
afterEach(() => machine.remove());

function fill(machine: TestMachine) {
  machine.toml = full;
  machine.secrets = { SHARE_PASSWORD_SAM: "a long password" };
  machine.addPool("tank", {
    "tank/photos": {},
    "tank/projects": {},
    "tank/old/dev": { type: "volume" },
  });
  machine.snapshots.set("tank/old/dev@move", {});
}

const nothingFailed = (result: MachineResult) =>
  expect(result.failed).toEqual([]);

async function applyAll(settings = machine.settings()) {
  const { id } = await settings.look();
  const result = await settings.apply(id);
  nothingFailed(result);
  return settings;
}

/** What counts in the end. */
const outcome = (machine: TestMachine) => ({
  users: machine.users,
  groups: machine.groups,
  passwords: [...machine.passwords],
  units: Object.fromEntries(
    [...machine.units].map(([name, state]) => [name, state]),
  ),
  shares: machine.file("etc/samba/shares.conf"),
  exports: machine.file("etc/exports.d/snakeden.exports"),
  ports: machine.file("etc/snakeden/firewall.d/_machine.nft"),
  ups: machine.file("etc/ups/upssched.conf"),
  loaded: machine.loaded,
  profiles: machine.activeProfiles.toSorted(),
  volume: machine.datasets.get("tank/vms/dev"),
  vm: machine.instances.get("dev"),
});

test("a new machine becomes what its file says, and then nothing differs", async () => {
  const settings = machine.settings();
  const { id, changes, problems } = await settings.look();
  expect(problems).toEqual([]);
  expect(changes.map(({ title }) => title)).toEqual([
    "Add the group family",
    "Add the group media",
    "Add the user sam",
    "Keep earlier states of tank/photos",
    "Let sam open shares",
    "Change the shares for computers",
    "Turn on file sharing for computers",
    "Change the folders for NFS",
    "Turn on NFS",
    "Change the open ports of the machine",
    "Look after the UPS",
    "Change the network",
    "Add the VM dev",
  ]);
  expect(machine.calls).toEqual([]);
  expect(existsSync(machine.paths.data)).toBe(false);

  const steps: string[] = [];
  nothingFailed(await settings.apply(id, (title) => steps.push(title)));
  expect(steps).toContain("Waiting until SnakeDen answers");
  expect(await settings.look()).toMatchObject({ changes: [], problems: [] });
  expect(machine.instances.get("dev")?.status).toBe("Running");
  expect(machine.passwords.has("sam")).toBe(true);
  expect(machine.calls.join("\n")).not.toContain("a long password");

  const before = machine.calls.length;
  nothingFailed(await settings.apply((await settings.look()).id));
  nothingFailed(await settings.repair());
  expect(machine.calls.length).toBe(before);
});

test("only what somebody has seen is applied", async () => {
  const settings = machine.settings();
  const { id } = await settings.look();
  machine.toml = full.replace("keep = 2", "keep = 1");
  await expect(settings.apply(id)).rejects.toThrow("Something else differs");
  expect(machine.calls).toEqual([]);
});

test("a mistake in the file changes nothing", async () => {
  const settings = await applyAll();
  machine.toml = full.replace("cpus = 4", "cpus = 0");
  await expect(settings.look()).rejects.toThrow("machine.toml has a mistake");
  const before = machine.calls.length;
  nothingFailed(await settings.repair());
  expect(machine.calls.length).toBe(before);
});

test("one change that fails doesn't keep the others from being made", async () => {
  machine.broken.set("groupadd", "groupadd: cannot lock /etc/group");
  machine.broken.set("exportfs", "exportfs: bad option");
  const settings = machine.settings();
  const { id } = await settings.look();
  const { failed, done } = await settings.apply(id);
  expect(failed[0]).toEqual({
    topic: "accounts",
    title: "Add the group family",
    problem:
      "Couldn't add the group family. groupadd says: groupadd: cannot lock /etc/group",
  });
  expect(done).toContain("Add the VM dev");
});

test(
  "a kill at any change does no harm",
  async () => {
    const reference = new TestMachine();
    fill(reference);
    const first = reference.settings();
    await first.apply((await first.look()).id);
    const count = reference.calls.length;
    const wanted = outcome(reference);
    await reference.remove();

    expect(count).toBeGreaterThan(15);

    for (let call = 0; call < count; call++) {
      for (const when of ["before", "after"] as const) {
        for (const reboots of [false, true]) {
          const machine = new TestMachine();
          fill(machine);
          const place = `${when} change ${call}${reboots ? ", with a restart" : ""}`;
          const killed = machine.settings();
          const { id } = await killed.look();
          const death = machine.killAtChange(call, when);
          void killed.apply(id);
          await death;
          const last = machine.calls.at(-1);
          machine.reviveAfterKill();
          if (reboots) machine.reboot();
          else machine.goBackAlone();

          const next = machine.settings();
          const { failed } = await next.recover();
          // Only a person tries the network again, so somebody has to hear about it.
          const lost = failed.filter(({ topic }) => topic !== "network");
          expect([place, last, lost]).toEqual([place, last, []]);
          const { id: rest, problems } = await next.look();
          expect([place, problems]).toEqual([place, []]);
          nothingFailed(await next.apply(rest));
          expect([place, (await next.look()).changes]).toEqual([place, []]);
          const { ups, ...others } = outcome(machine);
          expect({ place, ups, ...others }).toEqual({ place, ...wanted });
          await machine.remove();
        }
      }
    }
  },
  { timeout: 120_000 },
);

test("a pool that is missing turns its shares off, and they come back with it", async () => {
  const settings = await applyAll();
  const { pools, datasets } = machine;
  machine.pools = new Map();
  machine.datasets = new Map();
  nothingFailed(await settings.repair());
  expect(machine.file("etc/samba/shares.conf")).not.toContain("Photos");
  expect(machine.file("etc/exports.d/snakeden.exports")).not.toContain("/mnt");
  expect((await settings.look()).problems.map(({ text }) => text)).toEqual([
    "The pool tank is missing. Check that its disks are connected.",
    "The share Photos is off. The pool tank isn't open.",
    "Sharing /mnt/tank/projects over NFS is off. The pool tank isn't open.",
    "The VM dev can't start. The pool tank isn't open.",
  ]);
  const { missingPools, shares } = await settings.state();
  expect(missingPools).toEqual(["tank"]);
  expect(shares).toMatchObject([
    {
      name: "Photos",
      path: "/mnt/tank/photos",
      problem: "The pool tank isn't open.",
    },
  ]);

  Object.assign(machine, { pools, datasets });
  nothingFailed(await settings.repair());
  expect(machine.file("etc/samba/shares.conf")).toContain("[Photos]");
  expect(machine.loaded["etc/exports.d/snakeden.exports"]).toContain(
    "/mnt/tank/projects",
  );
});

test("a ZFS that doesn't answer turns nothing off", async () => {
  using log = spyOn(console, "error").mockImplementation(() => {});
  await applyAll();
  const before = outcome(machine);
  const slow = machine.settings({
    run: async (command, options) => {
      if (command[0] !== "zfs") return await machine.run(command, options);
      throw new Error("zfs took longer than 30 seconds.");
    },
  });
  nothingFailed(await slow.repair());
  expect(outcome(machine)).toEqual(before);
  const text = "ZFS doesn't answer, so nothing on its pools can change now.";
  const { changes, problems } = await slow.look();
  expect([changes, problems]).toEqual([[], [{ topic: "pools", text }]]);
  expect((await slow.state()).shares[0]?.problem).toBe(text);
  expect((await slow.recover()).failed[0]?.problem).toBe(text);
  // The same when only one folder hangs.
  const hanging = machine.settings({
    run: async (command, options) => {
      if (command[0] !== "realpath") return await machine.run(command, options);
      throw new Error("realpath took longer than 20 seconds.");
    },
  });
  nothingFailed(await hanging.repair());
  expect(outcome(machine)).toEqual(before);
  expect(log).toHaveBeenCalled();
});

test("after the system went back, what was agreed to is put back, unless Git wants something else", async () => {
  await applyAll();
  // /etc is as it was before the update, and Git has something new for the shares in the meantime.
  for (const file of ["samba/shares.conf", "exports.d/snakeden.exports"]) {
    rmSync(join(machine.paths.etc, file));
  }
  machine.users = machine.users.slice(0, 2);
  machine.toml = full.replace('name = "Photos"', 'name = "Pictures"');
  machine.secrets = { SHARE_PASSWORD_SAM: "a new password" };
  const settings = machine.settings();
  nothingFailed(await settings.recover());
  expect(machine.file("etc/exports.d/snakeden.exports")).toContain("projects");
  expect(machine.users.join("\n")).toContain("sam:x:1000");
  expect(machine.file("etc/samba/shares.conf")).toBeUndefined();
  const { changes } = await settings.look();
  expect(changes.map(({ title, details }) => [title, details])).toEqual([
    ["Change the password of sam for shares", undefined],
    ["Change the shares for computers", ["Pictures is added."]],
  ]);
  machine.toml = full;
  nothingFailed(await settings.repair());
  expect(machine.file("etc/samba/shares.conf")).toContain("[Photos]");
});

test("a change that went wrong and was taken back in Git doesn't come back", async () => {
  const ports = (list: string) => `ports = [${list}]\n`;
  machine.toml = ports('"443/tcp"');
  await applyAll();
  machine.toml = ports('"443/tcp", "1-65535/tcp"');
  machine.broken.set("nft", "trouble");
  const settings = machine.settings();
  const { failed } = await settings.apply((await settings.look()).id);
  expect(failed).toHaveLength(1);

  machine.toml = ports('"443/tcp"');
  machine.broken.clear();
  nothingFailed(await machine.settings().recover());
  const file = () => machine.file("etc/snakeden/firewall.d/_machine.nft");
  expect(file()).not.toContain("65535");
  expect(machine.file("data/agreed.toml")).toBe(machine.toml);

  // Also when something is left of the change that differs from both.
  rmSync(join(machine.paths.etc, "snakeden/firewall.d/_machine.nft"));
  machine.toml = ports('"80/tcp"');
  nothingFailed(await machine.settings().recover());
  expect(file()).toBeUndefined();
});

test("a machine that is as Git wants it counts as agreed", async () => {
  machine.toml = 'pools = ["tank"]\n';
  const settings = machine.settings();
  expect((await settings.look()).changes).toEqual([]);
  machine.time = new Date("2026-03-02T02:00:00Z");
  await settings.repair();
  await settings.tend();
  expect(machine.scrubbed).toEqual(["tank"]);
  // Not while a problem hides what it would do.
  machine.toml +=
    '[[export]]\npath = "/mnt/tank/none"\nclient = "192.0.2.9"\nuser = "sam"\n[[user]]\nname = "sam"\nuid = 0\ngroups = []\n';
  await settings.repair();
  expect(machine.file("data/agreed.toml")).toBe('pools = ["tank"]\n');
});

test("a repair that fails isn't tried again and again", async () => {
  const settings = await applyAll();
  rmSync(join(machine.paths.etc, "snakeden/firewall.d/_machine.nft"));
  machine.broken.set("nft", "nft: syntax error");
  expect((await settings.repair()).failed).toHaveLength(1);
  expect(await settings.repair()).toEqual({ done: [], failed: [] });
  // Later, the reason may be gone.
  machine.broken.clear();
  machine.time = new Date(machine.time.getTime() + 61 * 60_000);
  expect((await settings.repair()).done).toHaveLength(1);
});

test("nobody's file is overwritten", async () => {
  const { etc, untouched } = machine.paths;
  writeFileSync(join(etc, "samba/shares.conf"), "[mine]\n  path = /srv\n");
  writeFileSync(join(etc, "ups/ups.conf"), "maxretry = 3\n");
  writeFileSync(join(etc, "ups/upsd.conf"), "LISTEN 0.0.0.0\n");
  mkdirSync(join(untouched, "ups"), { recursive: true });
  writeFileSync(join(untouched, "ups/ups.conf"), "maxretry = 3\n");
  const settings = machine.settings();
  const { problems } = await settings.look();
  expect(problems.map(({ topic }) => topic)).toEqual(["shares", "ups"]);
  expect(problems[1]!.text).toContain("ups/upsd.conf. Move that file away");
  await settings.apply((await settings.look()).id);
  expect(machine.file("etc/samba/shares.conf")).toStartWith("[mine]");
  expect(machine.file("etc/ups/upsd.conf")).toBe("LISTEN 0.0.0.0\n");
});

test("what goes away from the file is turned off, and nothing is deleted", async () => {
  const settings = await applyAll();
  machine.toml = "";
  const { id, changes } = await settings.look();
  expect(changes.map(({ title }) => title)).toEqual([
    "Keep no new states of tank/photos",
    "Take the shares away from sam",
    "Change the shares for computers",
    "Turn off file sharing for computers",
    "Change the folders for NFS",
    "Turn off NFS",
    "Change the open ports of the machine",
    "Don't look after the UPS any more",
    "Turn off the VM dev",
  ]);
  nothingFailed(await settings.apply(id));
  expect(await settings.look()).toMatchObject({ changes: [], problems: [] });
  expect(machine.passwords.size).toBe(0);
  expect([...machine.units.values()]).not.toContainEqual({
    runs: true,
    starts: true,
  });
  expect(machine.file("etc/snakeden/firewall.d/_machine.nft")).toBeUndefined();
  expect(machine.instances.get("dev")?.status).toBe("Stopped");
  expect(machine.datasets.has("tank/vms/dev")).toBe(true);
  expect(machine.users.join("\n")).toContain("sam");
});

test("the state is told when it's different", async () => {
  const settings = await applyAll();
  const end = new AbortController();
  const told: unknown[] = [];
  const watching = settings.watch((state) => {
    told.push(state);
    end.abort();
  }, end.signal);
  await watching;
  expect(told).toEqual([await settings.state()]);
  expect(told[0]).toMatchObject({
    vms: [{ name: "dev", state: "running" }],
    ups: { power: "unknown" },
    snapshots: [
      {
        dataset: "tank/photos",
        lastAt: "2026-03-01T12:00:00.000Z",
      },
    ],
  });
});
