import { expect, test } from "bun:test";
import { readMachine } from "./machine.ts";
import { type Problem, reportTo } from "./problem.ts";

function read(text: string) {
  const problems: Problem[] = [];
  const machine = readMachine(text, reportTo(problems, "machine.toml"));
  return { machine, problems: problems.map((one) => one.text) };
}

const full = `
docker_socket = ["watcher"]
system_folders = ["monitor"]
ports = ["22/tcp"]
pools = ["tank"]

[network]
address = "192.0.2.10/24"
gateway = "192.0.2.1"
dns = ["1.1.1.1"]
bridge = "br0"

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
mac = "02:00:00:12:34:AB"
`;

test("reads everything about a machine", () => {
  expect(read(full)).toEqual({
    machine: {
      dockerSocket: ["watcher"],
      systemFolders: ["monitor"],
      ports: [{ from: 22, to: 22, protocol: "tcp" }],
      pools: ["tank"],
      network: {
        address: "192.0.2.10/24",
        gateway: "192.0.2.1",
        dns: ["1.1.1.1"],
        bridge: "br0",
      },
      ups: { shutdownAfter: 300 },
      registries: [{ host: "ghcr.io", user: "octocat" }],
      groups: [{ name: "family", gid: 1000 }],
      users: [{ name: "sam", uid: 1000, groups: ["family"] }],
      snapshots: [{ dataset: "tank/photos", schedule: "0 3 * * *", keep: 28 }],
      shares: [
        {
          name: "Photos",
          path: "/mnt/tank/photos",
          users: ["sam"],
          isWritable: true,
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
  ['"192.0.2.20"', '"*"', '[[export]] "/mnt/tank/projects": "client"'],
  ["uid = 1000", "uid = 0", '[[user]] "sam": "uid" isn\'t right'],
  ['"0 3 * * *"', '"daily"', "Write five fields"],
  ['"16GiB"', '"16"', 'Write it like "16GiB"'],
  ['"02:00:00:12:34:AB"', '"02:00"', "Write it like 02:00:00:12:34:56"],
  ['"tank/vms/dev"', '"tank"', "Write a ZFS volume with its pool"],
  ["cpus = 4", 'cpus = "4"', '"cpus" has to be a whole number'],
  ["writable = true", "writeable = true", '"writeable" isn\'t a setting'],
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
