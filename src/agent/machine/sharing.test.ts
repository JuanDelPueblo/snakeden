import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, rmdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import type { Dataset } from "./datasets.ts";
import { exportsFile } from "./exports.ts";
import { readMachine } from "../../config/machine.ts";
import { networkProfiles } from "./network.ts";
import { openShares } from "./ports.ts";
import { sharesFile } from "./shares.ts";
import { TestMachine } from "./test-machine.ts";

let machine: TestMachine;
const share = (more = "") => `
[[share]]
name = "Photos"
path = "/mnt/tank/photos/all"
users = ["sam"]
${more}
`;
const base = `
pools = ["tank"]

[[group]]
name = "family"
gid = 1000

[[user]]
name = "sam"
uid = 1001
groups = ["family"]
`;
const network = `
[network]
address = "192.0.2.10/24"
gateway = "192.0.2.1"
dns = []
`;
beforeEach(() => {
  machine = new TestMachine();
  machine.addPool("tank", { "tank/photos": {} });
  mkdirSync(join(machine.paths.mnt, "tank/photos/all"));
  machine.secrets = { SHARE_PASSWORD_SAM: "secret" };
});
afterEach(() => machine.remove());

const apply = async (toml: string) => {
  machine.toml = toml;
  const settings = machine.settings();
  const result = await settings.apply((await settings.look()).id);
  expect(result.failed).toEqual([]);
  return settings;
};
/** What the firewall of Debian opens for the shares and exports of the machine. */
const ports = () =>
  openShares(readMachine(machine.toml, () => {})).map(({ rule }) => rule);
const problems = async (toml: string) => {
  machine.toml = toml;
  return (await machine.settings().look()).problems.map(({ text }) => text);
};

test("a share is open for its users in the network of the machine", async () => {
  await apply(`${base}${network}${share("writable = true")}`);
  const file = machine.file("etc/samba/shares.conf")!;
  expect(file.slice(file.indexOf("[Photos]"))).toBe(`[Photos]
  path = /mnt/tank/photos/all
  valid users = sam
  read only = no
  guest ok = no
  hosts allow = 100.64.0.0/10 127.0.0.1 192.0.2.0/24 fd7a:115c:a1e0::/48
  create mask = 0664
  directory mask = 0775
`);
  expect(ports()).toEqual(["ip saddr 192.0.2.0/24 tcp dport 445"]);
});

test("each person can write or only read, and whoever has other rights opens the share again", async () => {
  machine.secrets = { ...machine.secrets, SHARE_PASSWORD_ADA: "other" };
  const people = `${base.replace("[[user]]", '[[user]]\nname = "ada"\nuid = 1002\ngroups = ["family"]\n\n[[user]]')}${network}`;
  const shared = (users: string, writable: string) =>
    `${people}${share(`writable = ${writable}`).replace('["sam"]', users)}`;
  const rights = () =>
    / {2}valid users = .*\n {2}read only = .*\n( {2}write list = .*\n)?/.exec(
      machine.file("etc/samba/shares.conf")!,
    )![0];
  const settings = await apply(shared('["sam", "ada"]', '["sam"]'));
  expect(rights()).toBe(
    "  valid users = sam ada\n  read only = yes\n  write list = sam\n",
  );
  expect((await settings.state()).shares).toMatchObject([
    { users: ["sam", "ada"], writers: ["sam"], isWritable: false },
  ]);
  // Nobody had it open before.
  expect(machine.closed).toEqual([]);

  machine.sharesOpen.set("31", "sam").set("32", "ada").set("33", "kim");
  machine.toml = shared('["sam", "ada"]', '["ada"]');
  const { changes } = await machine.settings().look();
  expect(changes).toMatchObject([
    {
      title: "Change the shares for computers",
      details: ["Photos changes. sam can only read. ada can change files."],
    },
  ]);
  await apply(machine.toml);
  expect(rights()).toContain("write list = ada\n");
  expect(machine.closed).toEqual(["Photos for 31", "Photos for 32"]);

  machine.closed = [];
  await apply(shared('["ada"]', "true"));
  expect(rights()).toBe("  valid users = ada\n  read only = no\n");
  expect(machine.closed).toEqual(["Photos for 31"]);
});

const withAda = (users: string, more = "", name = "Photos") =>
  `${base.replace("[[user]]", '[[user]]\nname = "ada"\nuid = 1002\ngroups = ["family"]\n\n[[user]]')}${network}
[[share]]
name = "${name}"
path = "/mnt/tank/photos/all"
users = ${users}
writable = true
${more}`;
const second = `[[share]]
name = "Second"
path = "/mnt/tank/photos"
users = ["ada"]
`;

test.each([
  ["Samba doesn't read the new file", "systemctl reload"],
  ["Samba doesn't close it", "smbcontrol 32"],
  ["nobody can be told", "smbcontrol smbd"],
])(
  "somebody who lost a share loses it at the next try, when at first %s",
  async (_, broken) => {
    machine.secrets = { ...machine.secrets, SHARE_PASSWORD_ADA: "other" };
    await apply(withAda('["sam", "ada"]', second));
    machine.sharesOpen.set("31", "sam").set("32", "ada");
    const isClosed = (name: string) =>
      machine.closed.includes(`${name} for smbd`) ||
      machine.closed.includes(`${name} for 32`);

    for (const next of ["apply", "repair", "recover"] as const) {
      machine.toml = withAda('["sam", "ada"]', second);
      await apply(machine.toml);
      // Both a share that changes and one that goes away.
      machine.toml = withAda('["sam"]');
      machine.closed = [];
      machine.broken.set(broken, "It doesn't work.");
      const one = machine.settings();
      const { failed } = await one.apply((await one.look()).id);
      expect(failed.map(({ topic }) => topic)).toEqual(["shares"]);
      // It doesn't count as done for as long as it doesn't work.
      const { changes } = await machine.settings().look();
      expect(changes.map(({ topic }) => topic)).toEqual(["shares"]);

      machine.broken.clear();
      machine.closed = [];
      // The agent has begun anew in between.
      const again = machine.settings();
      const result = await (next === "apply"
        ? again.apply((await again.look()).id)
        : again[next]());
      expect(result.failed).toEqual([]);
      expect([isClosed("Photos"), isClosed("Second")]).toEqual([true, true]);
      expect((await machine.settings().look()).changes).toEqual([]);
    }
  },
);

test("a process of Samba that has ended in the meantime keeps nothing open", async () => {
  machine.secrets = { ...machine.secrets, SHARE_PASSWORD_ADA: "other" };
  await apply(withAda('["sam", "ada"]'));
  machine.sharesOpen.set("32", "ada");
  machine.broken.set("smbcontrol 32", "Can't find pid for destination '32'");
  const { run } = machine;
  machine.run = async (command, options) => {
    const reply = await run(command, options);
    if (command[1] === "32") machine.sharesOpen.delete("32");
    return reply;
  };
  await apply(withAda('["sam"]'));
});

test("a share without users is written as before", async () => {
  await apply(withAda("[]"));
  expect(machine.file("etc/samba/shares.conf")).toContain(
    "  valid users = nobody\n  read only = no\n",
  );
  expect((await machine.settings().state()).shares).toMatchObject([
    { writers: [], isWritable: false },
  ]);
});

test("a share is open for whom it names, and without a network only over Tailscale", async () => {
  await apply(`${base}${share()}`);
  expect(ports()).toEqual([]);
  await apply(`${base}${network}${share('clients = ["2001:db8::1/64"]')}`);
  expect(ports()).toEqual(["ip6 saddr 2001:db8::/64 tcp dport 445"]);
});

test("snapshots of its dataset show up as previous versions", async () => {
  const snapshots = (dataset: string, children: boolean) => `
[[snapshots]]
dataset = "${dataset}"
schedule = "0 * * * *"
keep = 3
children = ${children}
`;
  const file = () => machine.file("etc/samba/shares.conf");
  await apply(`${base}${share()}${snapshots("tank", false)}`);
  expect(file()).not.toContain("shadow");
  await apply(`${base}${share()}${snapshots("tank", true)}`);
  expect(file()).toContain("vfs objects = shadow_copy2");
  await apply(`${base}${share()}${snapshots("tank/photos", false)}`);
  expect(file()).toContain("shadow:format = snakeden-%Y-%m-%dT%H-%M-%SZ");
});

test("a share stays off when its folder isn't what it should be", async () => {
  const text = `${base}${share()}`;
  const off = "The share Photos is off.";
  machine.datasets.set("tank/photos", { isMounted: false });
  expect(await problems(text)).toEqual([
    `${off} The folder tank/photos isn't open.`,
  ]);
  const locked = { isMounted: false, isLocked: true, keyOf: "tank/photos" };
  machine.datasets.set("tank/photos", locked);
  expect((await problems(text))[1]).toBe(
    `${off} The folder tank/photos is locked.`,
  );
  machine.datasets.set("tank/photos", { isMounted: true });
  const folder = join(machine.paths.mnt, "tank/photos/all");
  rmdirSync(folder);
  // Somebody has to agree to a new one, because the old one held something.
  expect(await problems(text)).toEqual([]);
  expect((await machine.settings().look()).changes).toContainEqual(
    expect.objectContaining({
      title: "Make the folder /mnt/tank/photos/all",
    }),
  );
  await machine.settings().repair();
  expect(machine.file("etc/samba/shares.conf")).not.toContain("photos/all");
  symlinkSync("/", folder);
  expect((await problems(text))[0]).toContain("is a link to another one.");
});

test("a user without a password is named", async () => {
  machine.secrets = {};
  expect(await problems(`${base}${share()}`)).toEqual([
    "sam can't open shares, because there is no password. Add SHARE_PASSWORD_SAM to secrets.env of this machine.",
  ]);
});

test("nothing is shared when smb.conf doesn't include the file", async () => {
  await Bun.write(join(machine.paths.etc, "samba/smb.conf"), "[global]\n");
  const [problem] = await problems(`${base}${share()}`);
  expect(problem).toContain('Add "include = ');
});

test("a folder for NFS belongs to one user, whoever writes there", async () => {
  const text = (client: string) => `${base}
[[export]]
path = "/mnt/tank/photos"
client = "${client}"
user = "sam"
`;
  await apply(text("192.0.2.20"));
  expect(machine.file("etc/exports.d/snakeden.exports")).toEndWith(
    '\n"/mnt/tank/photos" 192.0.2.20(rw,sync,no_subtree_check,all_squash,anonuid=1001,anongid=1000,crossmnt,mountpoint=/mnt/tank/photos)\n',
  );
  expect(ports()).toContain("ip saddr 192.0.2.20 tcp dport 2049");

  machine.toml = text("192.0.2.21");
  machine.broken.set("exportfs", "exportfs: bad option");
  const settings = machine.settings();
  const { failed } = await settings.apply((await settings.look()).id);
  expect(failed[0]?.problem).toContain("NFS doesn't take the new folders.");
  expect(machine.file("etc/exports.d/snakeden.exports")).toContain(
    "192.0.2.20",
  );
});

test("a dataset that waits for a person isn't shared as an empty folder", async () => {
  machine.addPool("tank", {
    "tank/photos": { isMounted: false, canMount: "noauto" },
  });
  expect(await problems(`${base}${share()}`)).toEqual([
    "The share Photos is off. The folder tank/photos isn't open.",
  ]);
  // One that only holds others has no files of its own.
  machine.addPool("tank", {
    "tank/photos": { isMounted: false, canMount: "off" },
  });
  expect(await problems(`${base}${share()}`)).toEqual([]);
});

test("a share says so when a dataset in it is missing", async () => {
  machine.addPool("tank", {
    "tank/photos": {},
    "tank/photos/all/raw": {
      ...{ isLocked: true, isMounted: false, keyOf: "tank/photos/all/raw" },
    },
  });
  const found = await problems(`${base}${share()}`);
  expect(found.at(-1)).toBe(
    "The share Photos isn't complete. The folder tank/photos/all/raw in it is locked, so its folder /mnt/tank/photos/all/raw is empty. Save nothing there.",
  );
  await apply(`${base}${share()}`);
  expect(machine.file("etc/samba/shares.conf")).toContain("[Photos]");
});

test("a new share can have a new folder, but none where a pool is missing", async () => {
  const toml = `${base}${network}${share("writable = true").replace("photos/all", "photos/new")}`;
  machine.toml = toml;
  const settings = machine.settings();
  const { changes, problems: left } = await settings.look();
  expect(left).toEqual([]);
  const title = "Make the folder /mnt/tank/photos/new";
  expect(changes.find((one) => one.title === title)?.details).toEqual([
    "The folder belongs to sam.",
  ]);
  await apply(toml);
  expect(machine.calls.find((one) => one.startsWith("install"))).toBe(
    "install --directory --mode=2775 --owner=1001 --group=1000 -- /mnt/tank/photos/new",
  );
  expect(machine.file("etc/samba/shares.conf")).toContain("photos/new");
  expect((await machine.settings().look()).changes).toEqual([]);

  // Later, a folder that is gone isn't made anew by itself.
  rmdirSync(join(machine.paths.mnt, "tank/photos/new"));
  await machine.settings().repair();
  expect(machine.file("etc/samba/shares.conf")).not.toContain("photos/new");
  machine.datasets.get("tank/photos")!.isMounted = false;
  const after = await machine.settings().look();
  expect(after.changes.map((one) => one.title)).not.toContain(title);
});

test("a folder for NFS can be read only", async () => {
  await apply(
    `${base}\n[[export]]\npath = "/mnt/tank/photos/all"\nclient = "192.0.2.20"\nuser = "sam"\nwritable = false\n`,
  );
  expect(machine.file("etc/exports.d/snakeden.exports")).toContain(
    "192.0.2.20(ro,sync,",
  );
});

test("a new folder never lands behind a link", async () => {
  const outside = join(machine.folder, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(machine.paths.mnt, "tank/photos/link"));
  machine.toml = `${base}${share().replace("photos/all", "photos/link/new")}`;
  const { changes, problems } = await machine.settings().look();
  expect(changes.map(({ title }) => title).join()).not.toContain("folder");
  expect(problems[0]?.text).toContain("would be behind a link to another one.");
});

test("a folder over NFS is open for several addresses, and one that goes is named", async () => {
  const nfs = (client: string) => `${base}${network}
[[export]]
path = "/mnt/tank/photos/all"
client = ${client}
user = "sam"
`;
  const settings = await apply(nfs('["192.0.2.20", "100.64.0.7"]'));
  const file = () =>
    machine
      .file("etc/exports.d/snakeden.exports")!
      .split("\n")
      .filter((line) => line.startsWith('"'))
      .map((line) => line.split("(")[0]);
  expect(file()).toEqual([
    '"/mnt/tank/photos/all" 192.0.2.20',
    '"/mnt/tank/photos/all" 100.64.0.7',
  ]);
  expect(ports()).toContain("ip saddr 100.64.0.7 tcp dport 2049");
  expect((await settings.state()).exports).toMatchObject([
    {
      clients: ["192.0.2.20", "100.64.0.7"],
      client: "192.0.2.20, 100.64.0.7",
    },
  ]);
  machine.toml = nfs('"192.0.2.20"');
  const { changes } = await machine.settings().look();
  expect(changes).toContainEqual({
    ...{ topic: "exports", title: "Change the folders for NFS" },
    details: ["/mnt/tank/photos/all is closed for 100.64.0.7."],
  });

  // The network next to it still has that computer.
  await apply(nfs('["192.0.2.20", "192.0.2.0/24"]'));
  machine.toml = nfs('"192.0.2.0/24"');
  const { changes: narrower } = await machine.settings().look();
  expect(narrower.find(({ topic }) => topic === "exports")).toEqual({
    ...{ topic: "exports", title: "Change the folders for NFS" },
  });
});

test("a folder with brackets in its name is told like any other", async () => {
  const nfs = (client: string) => `${base}${network}
[[export]]
path = "/mnt/tank/photos/all (old)"
client = ${client}
user = "sam"
`;
  mkdirSync(join(machine.paths.mnt, "tank/photos/all (old)"));
  machine.toml = nfs('["192.0.2.20", "192.0.2.21"]');
  const first = await machine.settings().look();
  expect(first.changes).toContainEqual({
    ...{ topic: "exports", title: "Change the folders for NFS" },
    details: [
      "/mnt/tank/photos/all (old), for 192.0.2.20",
      "/mnt/tank/photos/all (old), for 192.0.2.21",
    ],
  });
  await apply(machine.toml);
  machine.toml = nfs('"192.0.2.21"');
  expect((await machine.settings().look()).changes).toContainEqual({
    ...{ topic: "exports", title: "Change the folders for NFS" },
    details: ["/mnt/tank/photos/all (old) is closed for 192.0.2.20."],
  });
});

test("a value that a check has let through still can't become a line of its own", () => {
  const network = {
    ...{ address: "192.0.2.10/24", gateway: "192.0.2.1", dns: [] },
    nicOffload: true,
  };
  const user = { name: "sam", uid: 1000, groups: ["family"] };
  const groups = [{ name: "family", gid: 1000 }];
  const datasets = [{ name: "tank", mountpoint: "/mnt/tank" }] as Dataset[];
  const exported = (path: string, client: string) =>
    exportsFile(
      {
        ...{ users: [user], groups },
        exports: [{ path, client, user: "sam" }],
      },
      ...([datasets, new Map()] as const),
    );
  expect(exported("/mnt/tank/a b", "2001:db8::7/64")).toContain(
    '"/mnt/tank/a b" 2001:db8::/64(rw,',
  );
  for (const [path, client] of [
    ["/mnt/tank", '::1]?\n"\\057etc" *(rw,no_root_squash)\n#['],
    ["/mnt/tank", "*"],
    ["/mnt/tank", "192.0.2.1(rw) *"],
    ['/mnt/tank/" *(rw) "/mnt/tank', "192.0.2.1"],
    ["/mnt/tank/a\n/etc", "192.0.2.1"],
    ["/mnt/tank/\\057..", "192.0.2.1"],
  ] as const) {
    expect(() => exported(path, client)).toThrow("nothing was written");
  }

  const share = {
    ...{ name: "Photos", path: "/mnt/tank", users: ["sam"] },
    ...{ writable: true, clients: [] },
  };
  const shares = [{ ...share, path: "/mnt/tank/a\n  root preexec = reboot" }];
  expect(() =>
    sharesFile({ shares, network, snapshots: [] }, datasets, new Map()),
  ).toThrow("nothing was written");
  const gateway = "::1]?\n[proxy]\nmethod=1\n#[";
  expect(() =>
    networkProfiles({ ...network, gateway }, "02:00:00:00:00:01"),
  ).toThrow("nothing was written");
});
