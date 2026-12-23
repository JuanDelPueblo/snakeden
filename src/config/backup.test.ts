import { expect, test } from "bun:test";
import { readAppSettings } from "./app-settings.ts";
import { checkRepo } from "./check-repo.ts";
import { readMachine } from "./machine.ts";
import { type Problem, reportTo } from "./problem.ts";
import {
  encryptedFile,
  encryptedValues,
  homeKey,
  repoWith,
} from "./test-repo.ts";

function read(text: string) {
  const problems: Problem[] = [];
  const { backup } = readMachine(text, reportTo(problems, "machine.toml"));
  return { backup, problems: problems.map((one) => one.text) };
}

const full = `
docker_socket = ["watcher"]
pools = ["tank", "vault"]

[network]
address = "192.0.2.10/24"
gateway = "192.0.2.1"
dns = ["192.0.2.1"]
bridge = "br0"

[[vm]]
name = "dev"
cpus = 2
memory = "2GiB"
disk = "tank/vms/dev"
mac = "02:00:00:12:34:ab"

[[backup.target]]
name = "Google Drive"
kind = "rclone"
path = "drive:backups/home"
schedule = "0 3 * * *"
keep = { daily = 3, monthly = 6 }
apps = ["photos"]
upload_limit = 2000

[[backup.target]]
name = "Vault"
kind = "folder"
path = "/mnt/vault/backups/home"
schedule = "0 2 * * *"

[[backup.target]]
name = "Other server"
kind = "rest"
path = "https://backup.example.com/home/"
schedule = "0 4 * * *"

[[backup.target]]
name = "USB disk"
kind = "disk"
uuid = "0b2a7a52-5d0c-4a5e-9f0e-0e6d3a3c1b7a"
every = "14d"

[[backup.folder]]
path = "/mnt/tank/photos"
to = ["Vault"]

[[backup.vm]]
name = "dev"
to = "vault/vms"
schedule = "30 3 * * *"
keep = 4
`;

test("reads where backups go, and what is in them", () => {
  const keep = { daily: 7, weekly: 5, monthly: 12 };
  expect(read(full)).toEqual({
    backup: {
      targets: [
        {
          ...{ name: "Google Drive", kind: "rclone" },
          ...{ path: "drive:backups/home", schedule: "0 3 * * *" },
          keep: { daily: 3, weekly: 0, monthly: 6 },
          ...{ apps: ["photos"], uploadLimit: 2000 },
        },
        {
          ...{ name: "Vault", kind: "folder", keep },
          ...{ path: "/mnt/vault/backups/home", schedule: "0 2 * * *" },
        },
        {
          ...{ name: "Other server", kind: "rest", keep },
          path: "https://backup.example.com/home/",
          schedule: "0 4 * * *",
        },
        {
          ...{ name: "USB disk", kind: "disk", everyDays: 14, keep },
          uuid: "0b2a7a52-5d0c-4a5e-9f0e-0e6d3a3c1b7a",
        },
      ],
      folders: [{ path: "/mnt/tank/photos", to: ["Vault"] }],
      vms: [{ name: "dev", to: "vault/vms", schedule: "30 3 * * *", keep: 4 }],
    },
    problems: [],
  });
  expect(read("")).toEqual({ backup: undefined, problems: [] });
});

test.each([
  ['"drive:backups/home"', '"drive"', "the name of the remote in rclone.conf"],
  [
    'kind = "rclone"',
    'kind = "ftp"',
    '[[backup.target]] "Google Drive": "kind"',
  ],
  ["daily = 3, monthly = 6", "daily = 0", "This would keep nothing"],
  ['"/mnt/vault/backups/home"', '"/srv/backups"', "below /mnt"],
  ['"/mnt/vault/backups/home"', '"/mnt/vault"', "such as /mnt/vault/backups"],
  ['"/mnt/vault/backups/home"', '"/mnt/usb/a"', 'Add "usb" to pools'],
  [
    '"/mnt/vault/backups/home"',
    '"/mnt/tank/photos/backup"',
    'The backup target "Vault" is inside /mnt/tank/photos',
  ],
  ['schedule = "0 2 * * *"', "", '"schedule" is missing'],
  ['every = "14d"', 'schedule = "0 2 * * *"', '"schedule" isn\'t a setting'],
  ['every = "14d"', 'every = "monthly"', 'such as "30d"'],
  ['name = "USB disk"', 'name = "VAULT"', "nearly the same name"],
  ["https://backup", "https://sam:secret@backup", "belong in backup.env"],
  ['to = ["Vault"]', 'to = ["Vautl"]', 'goes to "Vautl"'],
  ['to = ["Vault"]', "", '[[backup.folder]] "/mnt/tank/photos": "to"'],
  ['to = "vault/vms"', 'to = "tank/copies"', "both would be lost together"],
  ['disk = "tank/vms/dev"', 'disk = "/mnt/tank/dev.img"', "is a file"],
  [
    "[[backup.vm]]",
    '[[snapshots]]\ndataset = "vault/vms/dev"\nschedule = "0 1 * * *"\nkeep = 3\n\n[[backup.vm]]',
    "There are snapshots of vault/vms/dev, which is the backup",
  ],
])("explains %s becoming %s", (from, to, problem) => {
  expect(full).toContain(from);
  expect(read(full.replace(from, to)).problems.join("\n")).toContain(problem);
});

test("an app can stay out of the backups", () => {
  const report = () => {
    throw new Error("Nothing is wrong.");
  };
  expect(readAppSettings("", report).backup).toBe(true);
  expect(readAppSettings("backup = false", report).backup).toBe(false);
});

test("backups need their password, and the sign-in of rclone", () => {
  const problemsWith = (files: Record<string, string | undefined>) =>
    checkRepo(repoWith({ "home/machine.toml": full, ...files })).map(
      ({ file, text }) => `${file} ${text}`,
    );
  const good = {
    "home/backup.env": encryptedValues(["BACKUP_PASSWORD"]),
    "home/backup/rclone.conf": encryptedFile(homeKey),
  };
  expect(problemsWith(good)).toEqual([]);

  const [password, rclone, ...more] = problemsWith({});
  expect(more).toEqual([]);
  expect(password).toStartWith(
    "home/backup.env This file is missing. The backups need these in it: BACKUP_PASSWORD",
  );
  expect(rclone).toStartWith("home/backup/rclone.conf This file is missing.");

  expect(
    problemsWith({
      "home/backup.env": "BACKUP_PASSWORD=hunter2",
      "home/backup/rclone.conf": "[drive]\ntype = drive\n",
    }).map((text) => text.slice(0, 60)),
  ).toEqual([
    "home/backup.env This file isn't encrypted. Change what is in",
    "home/backup/rclone.conf This file isn't encrypted as a whole",
  ]);
  expect(
    problemsWith({ ...good, "home/backup.env": encryptedValues(["OTHER"]) })[0],
  ).toStartWith("home/backup.env BACKUP_PASSWORD is missing");
  expect(
    problemsWith({
      ...good,
      "home/machine.toml": full.replace('apps = ["photos"]', 'apps = ["gone"]'),
    })[0],
  ).toContain('"Google Drive" names the app gone');
});
