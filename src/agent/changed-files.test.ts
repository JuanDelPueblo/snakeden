import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ChangedFiles, knownAccounts, type Known } from "./changed-files.ts";
import { header } from "./machine/files.ts";
import { Memory } from "./machine/memory.ts";
import { run } from "./run.ts";

let root: string;
let known: Known | undefined;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "changed-files-"));
  known = { apps: [], users: [], groups: [] };
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function put(folder: string, files: Record<string, string>) {
  for (const [path, content] of Object.entries(files)) {
    const file = join(root, folder, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}
/** What the image has, and what is there now. */
function machine(before: Record<string, string>, now: Record<string, string>) {
  put("usr/etc", before);
  put("etc", now);
  return new ChangedFiles({
    ...{ run, root, temporary: root, known: async () => known },
  });
}
const listed = async (files: ChangedFiles) =>
  (await files.list()).map(({ path, kind, note, canShow }) =>
    [kind, path, note, canShow && "shown"].filter(Boolean).join(" "),
  );

test("finds what somebody has added, changed and removed", async () => {
  const files = machine(
    {
      ...{ issue: "Hello\n", motd: "a\n", "same.conf": "1\n" },
      ...{ "cron.d/job": "0 0 * * * root true\n", "mode.sh": "1\n" },
    },
    {
      ...{ motd: "b\n", "same.conf": "1\n", "mode.sh": "1\n" },
      ...{ hosts: "192.0.2.1 nas\n", "foo.d/bar": "x\n" },
    },
  );
  chmodSync(join(root, "etc/mode.sh"), 0o755);
  symlinkSync("../usr/x", join(root, "etc/link"));
  expect(await listed(files)).toEqual([
    "removed /etc/cron.d/job",
    "added /etc/foo.d/bar",
    "added /etc/hosts shown",
    "removed /etc/issue",
    "added /etc/link",
    "changed /etc/mode.sh",
    "changed /etc/motd",
  ]);
});

test("leaves out what machines and SnakeDen write themselves", async () => {
  known!.apps = ["wiki"];
  const rule = "add rule inet snakeden allowed tcp dport 80 accept\n";
  const files = machine(
    { "samba/shares.conf": "# Nothing\n", "resolv.conf": "" },
    {
      ...{ "machine-id": "1\n", hostname: "nas\n", "resolv.conf": "a\n" },
      ...{ "ssh/ssh_host_ed25519_key": "k", "zfs/zpool.cache": "z" },
      ...{ "issue.d/50-host.issue": "a", ".rpm-ostree-x.stamp": "" },
      ...{ adjtime: "1", "passwd-": "", shadow: "root:!::\n" },
      "samba/shares.conf": `${header}[photos]\n`,
      "exports.d/snakeden.exports": header,
      "snakeden/firewall.d/wiki.nft": rule,
      "snakeden/firewall.d/dns.nft": rule,
      "systemd/system/multi-user.target.wants/smb.service": "",
      "systemd/system/snakeden-agent-trial.service": "",
      "systemd/system/multi-user.target.wants/mine.service": "",
    },
  );
  expect(await listed(files)).toEqual([
    "added /etc/snakeden/firewall.d/dns.nft shown",
    "added /etc/systemd/system/multi-user.target.wants/mine.service",
  ]);
});

test("names only the users, groups and mounts that nobody knows", async () => {
  put("usr/lib/sysusers.d", {
    "docker.conf":
      '# Comment\ng docker -\nu tailscale - "Tailscale"\nm nut dialout\n',
  });
  put("machine", {});
  mkdirSync(join(root, "machine"), { recursive: true });
  new Memory(join(root, "machine")).agree(
    '[[group]]\nname = "family"\ngid = 1000\n[[user]]\nname = "sam"\nuid = 1000\ngroups = ["family"]\n',
  );
  Object.assign(known!, knownAccounts(join(root, "machine")));
  const passwd = "root:x:0:0:root:/root:/bin/bash\n";
  const base = {
    passwd: `${passwd}tailscale:x:990:990::/:/sbin/nologin\nsam:x:1000:1000:SnakeDen:/:/sbin/nologin\n`,
    group:
      "root:x:0:\ndialout:x:18:nut\ndocker:x:989:\nfamily:x:1000:sam\nnew:x:970:\n",
    fstab: "# Comment\nUUID=1 / btrfs defaults 0 0\nUUID=2 /boot ext4 ro 0 0\n",
  };
  const files = machine({ passwd, group: "root:x:0:\ndialout:x:18:\n" }, base);
  expect(await listed(files)).toEqual([]);
  put("etc", {
    passwd: `${base.passwd.replace("/bin/bash", "/bin/zsh")}bob:x:1001:1001::/home/bob:/bin/bash\n`,
    group: `${base.group.replace("docker:x:989:", "docker:x:989:bob")}bob:x:1001:\n`,
    fstab: `${base.fstab}//nas/films /films cifs password=hunter2 0 0\n`,
  });
  expect(await listed(files)).toEqual([
    "added /etc/fstab Mounts: /films",
    "changed /etc/group Groups: docker (with bob), bob",
    "changed /etc/passwd Users: root, bob",
  ]);
});

test("shows a difference only when it can't hold a secret", async () => {
  const files = machine(
    { hosts: "127.0.0.1 localhost\n", "chrony.conf": "pool a\n" },
    {
      hosts: "127.0.0.1 localhost\n192.0.2.1 nas\n",
      "chrony.conf": "pool a\n# https://me:hunter2@example.com\n",
      "sysctl.d/99-mine.conf": "vm.swappiness = 1\n",
      "ssh/sshd_config.d/20-mine.conf": "PasswordAuthentication no\n",
      "modprobe.d/x.conf": "options x token=hunter2\n",
      "my.conf": "a = 1\n",
      "selinux/config": "\0",
    },
  );
  const all = await files.list();
  const find = (path: string) => all.find((one) => one.path === path)!;
  expect(await files.show(find("/etc/hosts").id)).toBe(
    "@@ -1 +1,2 @@\n 127.0.0.1 localhost\n+192.0.2.1 nas\n",
  );
  expect(all.filter(({ canShow }) => canShow).map(({ path }) => path)).toEqual([
    ...["/etc/hosts", "/etc/ssh/sshd_config.d/20-mine.conf"],
    "/etc/sysctl.d/99-mine.conf",
  ]);
  for (const path of ["/etc/chrony.conf", "/etc/my.conf"]) {
    await expect(files.show(find(path).id)).rejects.toThrow(
      "This file could hold a secret",
    );
  }
  await expect(files.show("0".repeat(32))).rejects.toThrow("as before again");
  // Somebody puts one in after the list was made.
  put("etc", { hosts: "# api_key: hunter2\n" });
  await expect(files.show(find("/etc/hosts").id)).rejects.toThrow("secret");
});

test("never shows where a link leads, or a key", async () => {
  const files = machine(
    {},
    {
      "secret/key.txt": "hidden\n",
      "sysctl.d/key.conf": "# AGE-SECRET-KEY-1QQQQ\n",
      "NetworkManager/system-connections/fixed.nmconnection": "id=fixed\n",
    },
  );
  const link = join(root, "etc/sysctl.d/link.conf");
  symlinkSync(join(root, "etc/secret/key.txt"), link);
  const all = await files.list();
  expect(all.map(({ path, canShow }) => [path, canShow])).toEqual([
    ["/etc/secret/key.txt", undefined],
    ["/etc/sysctl.d/key.conf", undefined],
    ["/etc/sysctl.d/link.conf", undefined],
  ]);
  await expect(files.show(all[2]!.id)).rejects.toThrow("could hold a secret");
});

test("says nothing until it's known what SnakeDen has made", async () => {
  known = undefined;
  const files = machine({}, { hosts: "a\n" });
  expect(await files.listSome()).toBeUndefined();
  await expect(files.list()).rejects.toThrow("Try again in a moment.");
  known = { apps: [], users: [], groups: [] };
  expect((await files.listSome())?.files).toHaveLength(1);
});

test("the report gets some, and doesn't look each time", async () => {
  const many = Array.from({ length: 120 }, (_, i) => [`x/${i}`, "1"]);
  const files = machine({}, Object.fromEntries(many));
  const first = await files.listSome();
  expect(first!.isCut).toBe(true);
  expect(first!.files).toHaveLength(100);
  rmSync(join(root, "etc/x"), { recursive: true });
  expect(await files.listSome()).toEqual(first!);
  await files.list();
  expect(await files.listSome()).toEqual({ files: [] });
});
