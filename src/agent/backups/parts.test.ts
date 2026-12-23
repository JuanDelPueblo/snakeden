import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layoutOf } from "../apps/layout.ts";
import { AppStates, type Version } from "../apps/state.ts";
import { Volumes } from "../apps/volumes.ts";
import { run } from "../run.ts";
import { FakeZfs } from "./fake-zfs.ts";
import { Freezer, ZfsFolders } from "./frozen.ts";
import { backupLayoutOf, folderNameOf, itemOf, tagOf } from "./layout.ts";
import { explain, memoryLimit } from "./restic.ts";
import { copyInto, freeNameIn, openInside, realPathOf } from "./safe-place.ts";
import {
  hider,
  newBackupPassword,
  placeRcloneConfig,
  readRemote,
} from "./secrets.ts";
import { itemsFor, readSettings } from "./settings.ts";
import { BackupState } from "./state.ts";
import { compare, survey } from "./survey.ts";
import type { Item } from "./types.ts";

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "backups-"));
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

test("a tag says what a backup is of", () => {
  const items: Item[] = [
    { kind: "app", app: "my-wiki" },
    { kind: "folder", path: "/mnt/tank/a, b/50 %2C/ü" },
    { kind: "machine" },
  ];
  for (const item of items) {
    expect(tagOf(item)).not.toContain(",");
    expect(itemOf(tagOf(item))).toEqual(item);
    expect(folderNameOf(item)).toMatch(/^[a-z0-9-]+$/);
  }
  expect(itemOf("by-hand")).toBeUndefined();
});

test("what restic says becomes a sentence for people", () => {
  const kindOf = (code: number, text: string) =>
    explain(code, text, "Drive").kind;
  expect(kindOf(10, "")).toBe("missing");
  expect(kindOf(12, "wrong password")).toBe("password");
  expect(kindOf(1, "write /a: no space left on device")).toBe("full");
  expect(
    kindOf(
      1,
      "googleapi: Error 403: The user's Drive storage quota has been exceeded., storageQuotaExceeded",
    ),
  ).toBe("full");
  expect(
    kindOf(1, `couldn't fetch token: invalid_grant: maybe token expired?`),
  ).toBe("sign-in");
  // This is about how fast, not about how much.
  expect(
    kindOf(1, "Error 403: Quota exceeded for quota metric 'Queries'"),
  ).toBe("other");
  expect(kindOf(1, "dial tcp: lookup x: no such host")).toBe("unreachable");
  expect(explain(1, "Something new", "Drive").words).toBeUndefined();
});

test("a small machine keeps most of its memory", () => {
  const gib = 1024 ** 3;
  expect(memoryLimit(0.5 * gib)).toBe("256MiB");
  expect(memoryLimit(4 * gib)).toBe("683MiB");
  expect(memoryLimit(64 * gib)).toBe("2048MiB");
});

const config = `[drive]
type = drive
token = {"access_token":"ya29.secret-access","refresh_token":"1//secret-refresh","expiry":"2026-01-01"}
client_secret = GOCSPX-secret

[other]
type = local
`;

test("secrets never show, not even in parts", () => {
  const hide = hider(
    { password: 'pass"word-1', rest: { user: "sam", password: "rest-pass" } },
    [config],
  );
  expect(
    hide(
      `pass"word-1 pass\\"word-1 rest-pass ya29.secret-access 1//secret-refresh GOCSPX-secret drive`,
    ),
  ).toBe("••• ••• ••• ••• ••• ••• drive");
  expect(newBackupPassword()).toMatch(/^([a-z2-9]{4}-){6}[a-z2-9]{4}$/);
  expect(newBackupPassword()).not.toBe(newBackupPassword());
});

test("the config of rclone is only replaced by a new one from Git", () => {
  const layout = backupLayoutOf(folder);
  const path = placeRcloneConfig("drive", config, layout);
  expect(statSync(path).mode & 0o777).toBe(0o600);
  writeFileSync(path, "refreshed");
  placeRcloneConfig("drive", config, layout);
  expect(readFileSync(path, "utf8")).toBe("refreshed");
  placeRcloneConfig("drive", `${config}\n`, layout);
  expect(readFileSync(path, "utf8")).toBe(`${config}\n`);
});

test("rclone.conf can't make rclone do anything else", () => {
  const { type, text } = readRemote(`# mine\n${config}`, "drive");
  expect(type).toBe("drive");
  expect(text).toStartWith("[drive]\ntype = drive\ntoken = {");
  expect(text).not.toContain("other");
  const refused = (remote: string) => {
    try {
      readRemote(`[drive]\n${remote}\n`, "drive");
      return "fine";
    } catch (error) {
      return (error as Error).message;
    }
  };
  expect(refused("type = webdav\nurl = https://dav.example.com")).toBe("fine");
  for (const setting of [
    "bearer_token_command = /x.sh",
    "global.rc_addr = :1",
    "override.dump = auth",
    "service_account_file = /etc/shadow",
    "ssh = /x.sh",
  ]) {
    const [name] = setting.split(" ");
    for (const type of ["webdav", "sftp", "drive"]) {
      expect(refused(`type = ${type}\n${setting}`)).toContain(
        `has the setting ${name}, which can't be used`,
      );
    }
  }
  // Rclone also takes a colon, and quotes around a name.
  for (const line of ["ssh: /x.sh", "`ssh` = /x.sh", '"ssh" = /x.sh']) {
    expect(refused(`type = sftp\n${line}`)).toContain("isn't a setting");
  }
  expect(refused("type = local")).toContain("a type that can't be used");
  expect(refused("type = constructor")).toContain("can't be used");
  expect(() => readRemote(config, "gone")).toThrow('the remote "gone"');
});

test("a link never leads out of a folder", () => {
  mkdirSync(join(folder, "top/a/b"), { recursive: true });
  symlinkSync("/etc", join(folder, "top/a/link"));
  const inside = (path: string) => {
    const open = openInside(join(folder, "top"), path);
    try {
      expect(realPathOf(open)).toBe(join(folder, "top", open.inside));
      return open.inside;
    } finally {
      open.close();
    }
  };
  expect(inside("a/b")).toBe("a/b");
  expect(inside(".")).toBe("");
  expect(inside("a/link/ssh")).toBe("a");
  expect(inside("a/gone/b")).toBe("a");
  expect(inside("a/../../..")).toBe("a");

  // It stays the same folder when somebody moves it.
  const open = openInside(join(folder, "top"), "a/b");
  renameSync(join(folder, "top/a"), join(folder, "top/c"));
  symlinkSync("/etc", join(folder, "top/a"));
  expect(realPathOf(open)).toBe(join(folder, "top/c/b"));
  open.close();
});

test("what is restored gets a name that is free", () => {
  const now = new Date(2026, 0, 5);
  expect(freeNameIn(folder, "a.jpg", now)).toBe("a.jpg.restored-2026-01-05");
  symlinkSync("/nowhere", join(folder, "a.jpg.restored-2026-01-05"));
  expect(freeNameIn(folder, "a.jpg", now)).toBe("a.jpg.restored-2026-01-05-2");
  const long = freeNameIn(folder, "ü".repeat(127), now);
  writeFileSync(join(folder, long), "");
});

test("everything in a folder is counted, whatever its name is", async () => {
  mkdirSync(join(folder, "a/b"), { recursive: true });
  for (const name of ["one\nline\r.txt", "two\u2028.txt", "👩‍💻.md"]) {
    writeFileSync(join(folder, "a", name), "12");
  }
  writeFileSync(
    Buffer.concat([Buffer.from(join(folder, "a/")), Buffer.from([0xff])]),
    "12",
  );
  truncateSync(join(folder, "a/two\u2028.txt"), 5_000_000);
  symlinkSync("nowhere", join(folder, "link"));
  const { diskBytes, ...found } = await survey(run, folder);
  expect(found).toEqual({ files: 4, folders: 2, others: 1, bytes: 5_000_006 });
  expect(diskBytes).toBeLessThan(100_000);
  expect(compare(found, found)).toBeUndefined();
  expect(compare(found, { ...found, bytes: 7 })).toBe(
    "Only 7 of 5000006 bytes are there.",
  );
  expect(compare({ ...found, bytes: 7 }, found)).toBe(
    "7 bytes were expected, but 5000006 are there.",
  );
  expect((await survey(run, join(folder, "gone"))).problem).toBeString();
});

test("what goes into a folder of somebody else is exactly the same", async () => {
  const [from, to] = [join(folder, "from"), join(folder, "to")];
  mkdirSync(join(from, "deep/empty"), { recursive: true });
  mkdirSync(to);
  const odd = Buffer.concat([Buffer.from(`${from}/deep/`), Buffer.from([255])]);
  writeFileSync(odd, "odd", { mode: 0o640 });
  symlinkSync("/etc/passwd", join(from, "link"));
  linkSync(odd, join(from, "deep/same"));
  linkSync(odd, join(from, "same"));
  chmodSync(join(from, "deep"), 0o2750);
  utimesSync(join(from, "deep"), 1, 2);
  await copyInto(from, { path: to }, "all");
  const list = (path: string) =>
    Bun.spawnSync(["find", ".", "-printf", "%P %y %m %U:%G %s %n %T@ %l\\n"], {
      cwd: path,
    })
      .stdout.toString()
      // The rest of a second isn't worth much.
      .replace(/(\.\d{3})\d+/g, "$1")
      .split("\n")
      .sort();
  expect(list(join(to, "all"))).toEqual(list(from));
  const copy = (name: string) => statSync(join(to, "all", name)).ino;
  expect(copy("same")).toBe(copy("deep/same"));
  // It never writes to something that is there, nor through a link.
  symlinkSync(join(folder, "outside"), join(to, "trap"));
  await expect(copyInto(odd, { path: to }, "trap")).rejects.toThrow("EEXIST");
  await expect(copyInto(from, { path: to }, "trap")).rejects.toThrow("EEXIST");
  expect(existsSync(join(folder, "outside"))).toBe(false);
});

test("the state survives a restart, and a damaged one doesn't stop anything", () => {
  const layout = backupLayoutOf(folder);
  new BackupState(layout).updateTarget("Drive", { repository: "abc" });
  expect(new BackupState(layout).target("Drive").repository).toBe("abc");
  writeFileSync(layout.state, "{");
  expect(new BackupState(layout).target("Drive").results).toEqual([]);
});

test("each target gets what machine.toml says", () => {
  const settings = readSettings(`
pools = ["tank", "vault"]
[[vm]]
name = "dev"
cpus = 1
memory = "1GiB"
disk = "tank/vms/dev"
mac = "02:00:00:00:00:01"
[network]
address = "192.0.2.2/24"
gateway = "192.0.2.1"
dns = []
bridge = "br0"
[[backup.target]]
name = "Drive"
kind = "rclone"
path = "drive:a"
schedule = "0 3 * * *"
apps = ["wiki"]
[[backup.target]]
name = "Vault"
kind = "folder"
path = "/mnt/vault/backups"
schedule = "0 3 * * *"
[[backup.folder]]
path = "/mnt/tank/photos"
to = ["Vault"]
[[backup.vm]]
name = "dev"
to = "vault/vms"
schedule = "0 3 * * *"
`);
  expect(settings.problem).toBeUndefined();
  expect(settings.vms).toEqual([
    {
      ...{ name: "dev", disk: "tank/vms/dev", to: "vault/vms", keep: 7 },
      schedule: "0 3 * * *",
    },
  ]);
  const apps = [
    { app: "wiki", name: "Wiki", isLeftOut: false },
    { app: "notes", name: "Notes", isLeftOut: false },
    { app: "scratch", name: "Scratch", isLeftOut: true },
  ];
  const [drive, vault] = settings.targets.map((target) =>
    itemsFor(target, settings, apps).map(tagOf),
  );
  expect(drive).toEqual(["app:wiki", "machine"]);
  expect(vault).toEqual([
    ...["app:wiki", "app:notes", "folder:/mnt/tank/photos", "machine"],
  ]);
  expect(readSettings("[[backup.target]]").problem).toContain('"name" is miss');
  expect(readSettings("ups = 1").problem).toBeUndefined();
});

test("the data of an app that is being changed isn't saved half done", async () => {
  const apps = layoutOf(folder);
  const states = new AppStates(apps);
  const version: Version = {
    ...{ commit: "c1", folder: "f1", at: "2026-01-01", isTraefik: false },
    about: { name: "Wiki", links: [], updates: "ask", jobs: [] },
    ...{ needs: [], ports: [], addresses: [], services: [], folders: [] },
  };
  const { data } = apps.app("wiki");
  mkdirSync(data, { recursive: true });
  writeFileSync(join(data, "a"), "whole");
  const volumes = new Volumes(run);
  let copies = 0;
  const layout = backupLayoutOf(folder);
  const freezer = new Freezer({
    ...{ run, machine: "home", apps, layout, states, volumes },
    folders: new ZfsFolders(new FakeZfs().run),
    machineFiles: ["state.json"],
    patienceMs: 200,
  });
  const item: Item = { kind: "app", app: "wiki" };
  const copy = volumes.copy.bind(volumes);
  volumes.copy = async (...rest) => {
    await copy(...rest);
    // An update begins and ends in this moment.
    if (++copies !== 1) return;
    states.update("wiki", { deployed: { ...version, at: "2026-01-02" } });
  };
  expect(await freezer.freeze(item, "a")).toBeUndefined();
  states.update("wiki", { deployed: version });
  const frozen = await freezer.freeze(item, "a");
  expect(copies).toBe(2);
  expect(frozen!.problem).toBeUndefined();
  expect(frozen!.manifest).toMatchObject({
    app: { name: "Wiki", commit: "c1" },
    content: { files: 1, bytes: 5 },
  });
  expect(readdirSync(frozen!.folder).sort()).toEqual(["data", "snakeden.json"]);
  await freezer.thaw(item, "a");

  states.update("wiki", {
    change: {
      ...{ id: "1", action: "deploy", startedAt: "2026-01-03" },
      phase: "switching",
    },
  });
  await expect(freezer.freeze(item, "a")).rejects.toThrow("being changed");
  await freezer.clear();
  expect(readdirSync(join(layout.frozen, "a"))).toEqual([]);
});

test("a folder of a pool is found when the way to it leads over a link", async () => {
  const zfs = new FakeZfs();
  for (const name of ["tank", "tank/media"]) zfs.add(name, "filesystem");
  // As /mnt leads to /var/mnt.
  const real = join(folder, "var");
  const way = join(folder, "mnt");
  mkdirSync(join(real, "tank/media/music"), { recursive: true });
  symlinkSync("var", way);
  zfs.mounts.push(
    { source: "tank", target: join(real, "tank") },
    { source: "tank/media", target: join(real, "tank/media") },
  );
  const folders = new ZfsFolders(zfs.run);
  const to = join(folder, "view");
  expect(await folders.take(join(way, "tank"), to, "a")).toBeUndefined();
  expect(zfs.commands.at(-1)).toMatch(
    new RegExp(`^mount -t zfs -o ro tank/media@\\S+ ${to}/media$`),
  );
  await folders.release(to, "a");
  await folders.take(join(way, "tank/media/music"), to, "a");
  expect(zfs.commands.at(-1)).toBe(`mount --bind ${to}.whole/music ${to}`);
  await folders.release(to, "a");
  // ZFS names the folder with the link, and it isn't there.
  zfs.locked.push({
    ...{ source: "tank/private", target: join(way, "tank/private") },
  });
  await expect(folders.take(join(way, "tank"), to, "a")).rejects.toThrow(
    "The dataset tank/private isn't mounted",
  );
  await expect(folders.take(join(way, "tank/no"), to, "a")).rejects.toThrow(
    `The folder ${way}/tank/no isn't there`,
  );
});

test("a folder of a pool is read from a snapshot, with the datasets in it", async () => {
  const zfs = new FakeZfs();
  for (const name of ["tank", "tank/media", "tank/media/films", "usb"]) {
    zfs.add(name, "filesystem");
  }
  const pool = join(folder, "tank");
  mkdirSync(join(pool, "media/music"), { recursive: true });
  zfs.mounts.push(
    { source: "tank", target: pool },
    { source: "tank/media", target: join(pool, "media") },
    { source: "tank/media/films", target: join(pool, "media/films") },
    { source: "usb", target: join(pool, "media/usb") },
  );
  const folders = new ZfsFolders(zfs.run);
  const to = join(folder, "view");
  const note = await folders.take(join(pool, "media"), to, "a");
  expect(note).toBeUndefined();
  const mounted = () =>
    zfs.commands
      .filter((one) => one.startsWith("mount"))
      .map((one) => one.replace(/@snakeden-backup-\w+/, "@now"));
  expect(mounted()).toEqual([
    `mount -t zfs -o ro tank/media@now ${to}`,
    `mount -t zfs -o ro tank/media/films@now ${to}/films`,
  ]);
  expect(zfs.marksOf("tank")).toEqual([]);
  await zfs.run(["zfs", "snapshot", "tank/media@of-somebody-else"]);
  await folders.release(to, "a");
  expect(zfs.marksOf("tank/media")).toEqual(["@of-somebody-else"]);
  expect(zfs.marksOf("tank/media/films")).toEqual([]);

  zfs.commands.length = 0;
  await folders.take(join(pool, "media/music"), to, "a");
  expect(mounted()).toEqual([
    `mount -t zfs -o ro tank/media@now ${to}.whole`,
    `mount --bind ${to}.whole/music ${to}`,
  ]);

  zfs.locked.push({ source: "tank/private", target: join(pool, "private") });
  mkdirSync(join(pool, "private/letters"), { recursive: true });
  await folders.release(to, "a");
  await folders.take(join(pool, "media/music"), to, "a");
  for (const path of [
    pool,
    join(pool, "private"),
    join(pool, "private/letters"),
  ]) {
    await expect(folders.take(path, to, "a")).rejects.toThrow(
      "The dataset tank/private isn't mounted",
    );
  }
  await expect(
    new ZfsFolders(new FakeZfs().run).take(pool, to, "a"),
  ).rejects.toThrow("Check that its pool is open.");
});
