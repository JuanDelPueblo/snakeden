import { expect, test } from "bun:test";
import { machineFormat, readMachine } from "./machine.ts";
import { type Problem, reportTo } from "./problem.ts";

function read(text: string) {
  const problems: Problem[] = [];
  const machine = readMachine(text, reportTo(problems, "machine.toml"));
  return { machine, problems: problems.map((one) => one.text) };
}

const full = `
docker_socket = ["watcher"]
system_access = ["monitor"]
ports = ["22/tcp"]
pools = ["tank"]

[network]
address = "192.0.2.10/24"
gateway = "192.0.2.1"
dns = ["1.1.1.1"]
bridge = "br0"
nic_offload = false

[disk_tests]
long_every = 90

[ups]
shutdown_after = 300

[[registry]]
host = "ghcr.io"
user = "octocat"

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
children = true

[[share]]
name = "Photos"
path = "/mnt/tank/photos"
users = ["sam"]
writable = true
clients = ["192.0.2.0/24"]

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
mac = "02:00:00:12:34:AB"
`;

test("reads everything about a machine", () => {
  expect(read(full)).toEqual({
    machine: {
      dockerSocket: ["watcher"],
      systemAccess: ["monitor"],
      ports: [{ from: 22, to: 22, protocol: "tcp" }],
      pools: ["tank"],
      network: {
        address: "192.0.2.10/24",
        gateway: "192.0.2.1",
        dns: ["1.1.1.1"],
        bridge: "br0",
        nicOffload: false,
      },
      diskTests: { short: 7, long: 90 },
      ups: { shutdownAfter: 300 },
      registries: [{ host: "ghcr.io", user: "octocat" }],
      groups: [{ name: "family", gid: 1000 }],
      users: [{ name: "sam", uid: 1000, groups: ["family"] }],
      snapshots: [
        {
          dataset: "tank/photos",
          schedule: "0 3 * * *",
          keep: 28,
          withChildren: true,
        },
      ],
      shares: [
        {
          name: "Photos",
          path: "/mnt/tank/photos",
          users: ["sam"],
          writable: true,
          clients: ["192.0.2.0/24"],
        },
      ],
      exports: [
        { path: "/mnt/tank/projects", client: "192.0.2.20", user: "sam" },
      ],
      vms: [
        {
          name: "dev",
          cpus: 4,
          memory: 16384,
          disk: "tank/vms/dev",
          from: "tank/old/dev@move",
          mac: "02:00:00:12:34:ab",
          autostart: true,
        },
      ],
    },
    problems: [],
  });
});

test("an empty file is a machine too", () => {
  const { machine, problems } = read("");
  expect(problems).toEqual([]);
  expect(machine.network).toBeUndefined();
});

test.each([
  ['pools = ["tank"]', "pools = []", 'Add "tank" to pools.'],
  ['bridge = "br0"', "", "Add bridge to [network]"],
  ['users = ["sam"]', 'users = ["max"]', "names the user max"],
  ['user = "sam"', 'user = "max"', "names the user max"],
  ['groups = ["family"]', 'groups = ["work"]', "in the group work"],
  ['"192.0.2.10/24"', '"192.0.2.10"', "such as 192.0.2.10/24"],
  ['"192.0.2.1"', '"192.0.2.300"', '"gateway" isn\'t right'],
  ['"192.0.2.20"', '["192.0.2.20", "*"]', '"*" in client isn\'t right'],
  ['"192.0.2.20"', "[]", '"client" is empty'],
  ['"192.0.2.20"', '"*"', '[[export]] "/mnt/tank/projects": "client"'],
  ["uid = 1000", "uid = 0", '[[user]] "sam": "uid" isn\'t right'],
  ['"0 3 * * *"', '"daily"', "Write five fields"],
  ['"16GiB"', '"16"', 'Write it like "16GiB"'],
  ['"02:00:00:12:34:AB"', '"02:00"', "Write it like 02:00:00:12:34:56"],
  ['"tank/vms/dev"', '"tank"', "Write a ZFS volume with its pool"],
  ["cpus = 4", 'cpus = "4"', '"cpus" has to be a whole number'],
  ["writable = true", 'writable = ["max"]', 'and "users" doesn\'t'],
  ["writable = true", 'writable = "sam"', "true, false or a list of users"],
  ["writable = true", "writeable = true", '"writeable" isn\'t a setting'],
  ['"br0"', '"br-lan"', '"bridge" isn\'t right'],
  ['"br0"', '"docker0"', '"bridge" isn\'t right'],
  ['"br0"', '"lo"', '"bridge" isn\'t right'],
  ['"192.0.2.10/24"', '"192.0.2.10/0"', '"address" isn\'t right'],
  ['"192.0.2.20"', '"0.0.0.0/0"', '"client" isn\'t right'],
  [
    "[[share]]",
    '[[snapshots]]\ndataset = "tank/photos"\nschedule = "0  3 * * *"\nkeep = 3\n[[share]]',
    'Two [[snapshots]] are of tank/photos at "0 3 * * *".',
  ],
  ['name = "Photos"', 'name = "homes"', "Samba keeps global, homes"],
  ['path = "/mnt/tank/photos"', 'path = "/mnt/tank/%U"', '"path" isn\'t right'],
  ['clients = ["192.0.2.0/24"]', 'clients = ["all"]', '"all" in clients'],
  ['gateway = "192.0.2.1"', 'gateway = "2001:db8::1"', "of different kinds"],
  ['"tank/old/dev@move"', '"tank/old/dev"', "Write the snapshot"],
  ['"tank/old/dev@move"', '"tank/vms/dev@move"', "is made from itself"],
  ['"tank/old/dev@move"', '"old/dev@move"', "in the same pool"],
  ["shutdown_after = 300", "", '[ups]: "shutdown_after" is missing'],
])("explains %s becoming %s", (from, to, problem) => {
  expect(full).toContain(from);
  expect(read(full.replace(from, to)).problems.join("\n")).toContain(problem);
});

test("numbers and names are used once", () => {
  const twice = `${full}
[[user]]
name = "max"
uid = 1000
groups = ["family"]
`;
  expect(read(twice).problems).toEqual([
    "Two users have the number 1000. Change or remove one.",
  ]);
});

/** Each of these was taken as an address, and then a line of its own in a file that root reads. */
const smuggled = [
  '::1]?\\n\\"\\\\057etc\\" *(rw,no_root_squash)\\n#[',
  "::1]?x[",
  "::1%eth0",
  "fe80::1%$(reboot)",
  "192.0.2.010",
  "192.0.2.1\\n",
  "192.0.2.256",
  "1.2.3",
];
test.each(smuggled)("%s isn't an address, wherever it stands", (text) => {
  const places = [
    [`client = "192.0.2.20"`, `client = "${text}"`],
    [`client = "192.0.2.20"`, `client = "${text}/64"`],
    [`gateway = "192.0.2.1"`, `gateway = "${text}"`],
    [`address = "192.0.2.10/24"`, `address = "${text}/24"`],
    [`address = "192.0.2.10/24"`, `address = "192.0.2.10/24/${text}"`],
    [/^dns = .*$/m, `dns = ["${text}"]`],
    [/^clients = .*$/m, `clients = ["${text}"]`],
  ] as const;
  for (const [good, bad] of places) {
    const changed = full.replace(good, () => bad);
    expect(changed).not.toBe(full);
    const { machine, problems } = read(changed);
    expect([bad, problems.length > 0]).toEqual([bad, true]);
    const { exports, network, shares } = machine;
    // Whoever doesn't look at the mistakes gets nothing of it either.
    expect(JSON.stringify([exports, network, shares])).not.toMatch(
      /root_squash|eth0|reboot|\?x|\.010|\\n|\.256|"1\.2\.3/,
    );
  }
});

test("addresses of both versions are taken", () => {
  for (const good of [
    ...["2001:db8::7", "2001:db8::/32", "::1", "::ffff:192.0.2.1"],
    ...["192.0.2.0/24", "0.0.0.0"],
  ]) {
    const { problems } = read(full.replace("192.0.2.20", good));
    expect([good, problems]).toEqual([good, []]);
  }
});

test("a line break is a mistake in every text, also where nothing else is checked", () => {
  const say = "a line break or another character that can't be seen";
  const registry = full.replace('user = "octocat"', 'user = "octo\\ncat"');
  expect(read(registry).problems.join()).toContain(`registry.user has ${say}`);
  const target = `${full}
[[backup.target]]
name = "Drive"
kind = "rest"
path = "https://backup.example.com/a\\nb"
schedule = "0 2 * * *"
`;
  expect(read(target).problems.join()).toContain(say);
});

test("a mistake is named with its line, also in a file that can't be read", () => {
  const linesOf = (text: string) => {
    const problems: Problem[] = [];
    readMachine(text, reportTo(problems, "machine.toml"));
    return [...new Set(problems.map(({ line }) => line))];
  };
  expect(
    linesOf('pools = ["tank"]\n\n[ups]\nshutdown_after = "soon"\n'),
  ).toEqual([4]);
  expect(linesOf('# Mine\npool = ["tank"]\n')).toEqual([2]);
  const shares = `[[share]]
name = "Films"
path = "/mnt/tank/films"
users = []

[[share]]
# The path is wrong.
name = "Photos"
path = "tank"
users = ["sam"]
`;
  expect(linesOf(shares)).toEqual([9]);
  // From a computer with Windows.
  const text = "pools = []\r\n\r\n[ups]\r\nshutdown_after =\r\n";
  expect(linesOf(text)).toEqual([4]);
  // Without the key, the table is the place.
  expect(linesOf(shares.replace('path = "tank"\n', ""))).toEqual([6]);
  expect(linesOf("[[shares]]\nname = 1\n")).toEqual([1]);
  expect(linesOf("[ups]\nshutdown_after = 5\n\n# Then\npools = \n")).toEqual([
    5,
  ]);
  expect(linesOf('pools = [\n  "tank",\n')).toEqual([1]);
  // In a text over several lines, anything can look like a key.
  expect(linesOf('pools = """\nups = 1\n"""\n')).toEqual([undefined]);
});

test("a folder over NFS has each client once, and no more than the den hears of", () => {
  const twice = `${full}
[[export]]
path = "/mnt/tank/projects"
client = ["192.0.2.20/32"]
user = "sam"
writable = false
`;
  expect(read(twice).problems).toEqual([
    "The folder /mnt/tank/projects is shared with 192.0.2.20 and 192.0.2.20/32, which are the same. Remove one.",
  ]);
  const many = (count: number) =>
    full.replace(
      '"192.0.2.20"',
      JSON.stringify(
        Array.from({ length: count }, (_, i) => `198.51.100.${i}`),
      ),
    );
  expect(read(many(100)).problems).toEqual([]);
  expect(read(many(101)).problems.join()).toContain("more than 100 addresses");
});

const restored = `pools = ["tank", "vault"]

[network]
address = "192.0.2.10/24"
gateway = "192.0.2.1"
dns = []
bridge = "br0"

[[vm]]
name = "dev"
cpus = 2
memory = "2GiB"
disk = "tank/vms/dev-restored"
previous_disk = "tank/vms/dev"
previous_backup = "vault/vms"
mac = "02:00:00:12:34:56"
`;

test("a restored VM keeps its previous disk and backup, also without a selected backup", () => {
  expect(machineFormat).toBe(6);
  const { machine, problems } = read(restored);
  expect(problems).toEqual([]);
  expect(machine.vms[0]).toMatchObject({
    disk: "tank/vms/dev-restored",
    previousDisk: "tank/vms/dev",
    previousBackup: "vault/vms",
  });
});

test("a previous disk and backup are paired and point to safe, separate places", () => {
  const problemsOf = (text: string) => read(text).problems.join("\n");
  expect(
    problemsOf(restored.replace('previous_backup = "vault/vms"\n', "")),
  ).toContain('"previous_disk" and "previous_backup" go together');
  expect(
    problemsOf(restored.replace('previous_disk = "tank/vms/dev"\n', "")),
  ).toContain('"previous_disk" and "previous_backup" go together');
  for (const [from, to] of [
    ['previous_disk = "tank/vms/dev"', 'previous_disk = "/mnt/tank/vms/dev"'],
    ['previous_disk = "tank/vms/dev"', 'previous_disk = "tank/vms/../dev"'],
    ['previous_backup = "vault/vms"', 'previous_backup = "vault"'],
    ['previous_backup = "vault/vms"', 'previous_backup = "/mnt/vault/vms"'],
    ['previous_backup = "vault/vms"', 'previous_backup = "vault/../vms"'],
  ] as const) {
    expect(restored).toContain(from);
    expect(problemsOf(restored.replace(from, to))).toContain("isn't right");
  }
  expect(
    problemsOf(
      restored.replace(
        'previous_disk = "tank/vms/dev"',
        'previous_disk = "tank/vms/dev-restored"',
      ),
    ),
  ).toContain("same as its disk");
  expect(
    problemsOf(
      restored.replace(
        'previous_disk = "tank/vms/dev"',
        'previous_disk = "tank/other/dev"',
      ),
    ),
  ).toContain("has to be next to tank/vms/dev-restored");
  expect(
    problemsOf(
      restored.replace(
        'previous_backup = "vault/vms"',
        'previous_backup = "tank/vms"',
      ),
    ),
  ).toContain("same pool as its disk");
  expect(
    problemsOf(
      restored.replace(
        'previous_backup = "vault/vms"',
        'previous_backup = "missing/vms"',
      ),
    ),
  ).toContain('Add "missing" to pools');
});

test("a previous disk cannot be another VM's disk or a copy volume", () => {
  const otherVm = `${restored}
[[vm]]
name = "other"
cpus = 1
memory = "1GiB"
disk = "tank/vms/dev"
mac = "02:00:00:12:34:57"
`;
  expect(read(otherVm).problems.join("\n")).toContain(
    "is used by the VM other",
  );
  const copy = `pools = ["tank", "vault", "other"]

[network]
address = "192.0.2.10/24"
gateway = "192.0.2.1"
dns = []
bridge = "br0"

[[vm]]
name = "dev"
cpus = 2
memory = "2GiB"
disk = "tank/vms/dev-restored"
previous_disk = "tank/vms/other"
previous_backup = "vault/vms"
mac = "02:00:00:12:34:56"

[[vm]]
name = "other"
cpus = 1
memory = "1GiB"
disk = "other/vms/other"
mac = "02:00:00:12:34:57"

[[backup.vm]]
name = "other"
to = "tank/vms"
schedule = "0 1 * * *"
keep = 7
`;
  expect(read(copy).problems.join("\n")).toContain(
    "is the copy of the VM other",
  );
});

test("reads what SnakeDen looks after on a machine with Debian", () => {
  const { machine, problems } = read(`packages = ["restic", "g++", "python3.13"]
[updates]
automatic = "security"
[ssh]
password_login = false
[firewall]
incoming = "closed"
`);
  expect(problems).toEqual([]);
  expect(machine).toMatchObject({
    packages: ["restic", "g++", "python3.13"],
    updates: { automatic: "security" },
    ssh: { passwordLogin: false },
    firewall: { incoming: "closed" },
  });
  // Nobody has decided about this one.
  expect(machine.ssh).not.toHaveProperty("rootLogin");

  const { packages, updates, ssh, firewall } = read("").machine;
  expect([packages, updates, ssh, firewall]).toEqual(Array(4).fill(undefined));
});

test("a package is only a name, never an option or a version of apt", () => {
  for (const name of [
    ...["--reinstall", "restic=0.18", "restic/sid", "vim-", "Restic", "*"],
    ...["vim nano", "./own.deb", "", "x"],
  ]) {
    const { problems } = read(`packages = [${JSON.stringify(name)}]\n`);
    expect([name, problems.length]).toEqual([name, 1]);
  }
  expect(
    read('[updates]\nautomatic = "off"\nsnapshots = 3\n').machine.updates,
  ).toEqual({ automatic: "off", snapshots: 3 });
  for (const wrong of [
    '[updates]\nautomatic = "all"\n',
    '[updates]\nautomatic = "off"\nsnapshots = 0\n',
    '[firewall]\nincoming = "open"\n',
    '[ssh]\npassword_login = "no"\n',
    "[ssh]\nport = 22\n",
  ]) {
    expect([wrong, read(wrong).problems.length]).toEqual([wrong, 1]);
  }
});
