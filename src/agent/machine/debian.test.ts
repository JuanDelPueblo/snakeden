import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Run } from "../run.ts";
import { keptSystems, nextKernel, startOlder } from "./debian-keeper.ts";
import type { DebianChanger, DebianTrial } from "./debian-types.ts";
import { header } from "./files.ts";
import { createMachineSettings } from "./settings.ts";

let root: string;
let toml: string;
/** Answers by the start of a command. Those of the test come before the usual ones. */
let answers: Record<string, string | { code: number; error: string }>;
let commands: string[];
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "debian-"));
  toml = "";
  answers = {};
  commands = [];
  put("etc/passwd", "root:x:0:0:root:/root:/bin/bash\n");
  put("root/.ssh/authorized_keys", "ssh-ed25519 AAAA key\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function put(path: string, content: string) {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

// What Debian 13 says after its installation, with SSH and automatic updates.
const packages = `bash\tinstalled\t
exim4-daemon-light\tinstalled\tdefault-mta, mail-transport-agent
nano\tconfig-files\t
openssh-server\tinstalled\tssh-server
unattended-upgrades\tinstalled\t
vim\thalf-configured\teditor
`;
const aptConfig = `APT::Architecture "amd64";
APT::Periodic "";
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
Unattended-Upgrade::Origins-Pattern "";
Unattended-Upgrade::Origins-Pattern:: "origin=Debian,codename=\${distro_codename},label=Debian";
Unattended-Upgrade::Origins-Pattern:: "origin=Debian,codename=\${distro_codename}-security,label=Debian-Security";
`;
const timersOn = `ActiveState=active
UnitFileState=enabled

ActiveState=active
UnitFileState=enabled
`;
const sshd = `port 22
usepam yes
permitrootlogin without-password
passwordauthentication yes
kbdinteractiveauthentication no
authorizedkeyscommand none
authorizedkeysfile .ssh/authorized_keys .ssh/authorized_keys2
authenticationmethods any
`;
const noTable = {
  code: 1,
  error:
    "Error: No such file or directory\nlist table inet snakeden_host\n                ^^^^^^^^^^^^^\n",
};
const usual = {
  "dpkg-query --show": packages,
  "apt-config dump": aptConfig,
  "systemctl show": timersOn,
  "/usr/sbin/sshd -T": sshd,
  "nft --stateless list table inet snakeden_host": noTable,
};

const run: Run = async (command) => {
  const words = command.join(" ");
  commands.push(words);
  const answer = Object.entries({ ...usual, ...answers }).findLast(([start]) =>
    words.startsWith(start),
  )?.[1];
  if (answer === undefined) {
    throw Object.assign(new Error(command[0]), { code: "ENOENT" });
  }
  return typeof answer === "string"
    ? { code: 0, out: answer, error: "" }
    : { out: "", ...answer };
};

const settings = (changer?: DebianChanger) =>
  createMachineSettings({
    readConfig: async () => ({ toml, secrets: {} }),
    reachDen: async () => true,
    run,
    paths: {
      ...{ etc: join(root, "etc"), data: join(root, "data") },
      ...{ sys: join(root, "sys"), helpers: join(root, "helpers") },
      modules: join(root, "modules"),
    },
    debian: { root, ...(changer && { changer }) },
  });
const look = async (changer?: DebianChanger) => {
  const { changes, problems } = await settings(changer).look();
  return {
    titles: changes.map(({ title }) => title),
    problems: problems.map(({ text }) => text),
    changes,
  };
};

/** Does nothing, and says what was asked of it. */
function testChanger(): DebianChanger & { asked: string[]; on?: DebianTrial } {
  const asked: string[] = [];
  const changer = {
    asked,
    on: undefined as DebianTrial | undefined,
    change: async (topic: string, _want: unknown, titles: string[]) => {
      asked.push(`${topic}: ${titles.join(", ")}`);
    },
    trial: () => changer.on,
    keep: async () => {
      asked.push("keep");
      changer.on = undefined;
    },
    installUpdates: async () => {},
    restart: async () => {},
    firewallRules: () => "table inet snakeden_host {\n}\n",
  };
  return changer;
}

const everything = `packages = ["restic", "bash"]
[updates]
automatic = "security"
[ssh]
password_login = false
root_login = false
[firewall]
incoming = "closed"
`;

test("what machine.toml doesn't say is Debian's, and nobody even looks at it", async () => {
  answers["apt-config dump"] = "";
  answers["dpkg-query --show"] = "";
  expect(await look()).toMatchObject({ titles: [], problems: [] });
  expect(commands).toEqual([]);
});

/** One of each part that Debian needs programs for. */
const home = `
pools = ["tank"]
[network]
address = "192.0.2.10/24"
gateway = "192.0.2.1"
dns = ["192.0.2.1"]
bridge = "br0"
[ups]
shutdown_after = 300
[[group]]
name = "family"
gid = 1100
[[user]]
name = "sam"
uid = 1100
groups = ["family"]
[[snapshots]]
dataset = "tank/photos"
schedule = "0 3 * * *"
keep = 7
[[share]]
name = "Photos"
path = "/mnt/tank/photos"
users = ["sam"]
[[export]]
path = "/mnt/tank/code"
client = "192.0.2.20"
user = "sam"
[[vm]]
name = "dev"
cpus = 2
memory = "2GiB"
disk = "tank/vms/dev"
mac = "52:54:00:12:34:56"
`;
const links = JSON.stringify([
  { ifname: "enp1s0", address: "52:54:00:aa:bb:cc", link_type: "ether" },
]);
const atHome = {
  "uname -r": "6.12.74+deb13-amd64\n",
  "getent passwd": "root:x:0:0:root:/root:/bin/bash\n",
  "getent group": "root:x:0:\n",
  "ip -json -details link show": links,
  "ip -json -4 route show default": '[{"dev":"enp1s0","gateway":"192.0.2.1"}]',
};

test("the programs for a part of machine.toml come first, and the rest waits for them", async () => {
  toml = home;
  Object.assign(answers, atHome);
  const { titles, problems, changes } = await look(testChanger());
  expect(problems).toEqual([]);
  // Without ZFS, nobody says that a pool, a share or the disk of a VM is missing.
  expect(titles).toEqual([
    "Add the group family",
    "Add the user sam",
    "Install ZFS",
    "Install Samba",
    "Install the NFS server",
    "Install NUT",
    "Change the network",
    "Install Incus",
  ]);
  expect(changes[6]!.details).toContain("NetworkManager is installed for it.");
  expect(changes[6]!.warning).toContain("undone");
});

test("only what machine.toml names is installed", async () => {
  toml = "[ups]\nshutdown_after = 300\n";
  expect((await look(testChanger())).titles).toEqual(["Install NUT"]);
  toml = everything;
  const { titles } = await look(testChanger());
  expect(titles.filter((title) => title.startsWith("Install"))).toEqual([
    "Install the package restic",
  ]);
  expect(commands.join("\n")).not.toMatch(/zfs|zpool|smb|nut|incus|nmcli/);
});

test("shows each difference, and no way to make them without a changer", async () => {
  toml = everything;
  answers["apt-config dump"] = aptConfig.replace(
    'Unattended-Upgrade "1"',
    'Unattended-Upgrade "0"',
  );
  const { titles, problems, changes } = await look();
  expect(titles).toEqual([
    "Install the package restic",
    "Turn on automatic security updates",
    "Turn off SSH sign-in with a password",
    "Turn off SSH sign-in as root",
    "Close incoming ports",
  ]);
  expect(problems).toEqual([]);
  expect(changes[1]!.details).toEqual([
    "Debian doesn't install updates by itself.",
  ]);
  // Nobody can keep what nobody can apply.
  expect(JSON.stringify(changes)).not.toContain("keep the changes");

  const own = settings();
  const { id, isOnlyShown } = await own.look();
  expect(isOnlyShown).toBe(true);
  await expect(own.apply(id)).rejects.toThrow("only shows what differs");
  await expect(own.keep()).rejects.toThrow("only shows what differs");
});

test("a look runs only commands that can't change the machine", async () => {
  toml = everything;
  answers["nft --stateless list table inet snakeden_host"] = "table";
  answers["unshare --net"] = "table";
  await look(testChanger());
  expect(new Set(commands)).toEqual(
    new Set([
      "dpkg-query --show --showformat ${Package}\\t${db:Status-Status}\\t${Provides}\\n",
      "apt-config dump",
      "systemctl show --property=ActiveState,UnitFileState apt-daily.timer apt-daily-upgrade.timer",
      "/usr/sbin/sshd -T",
      "nft --stateless list table inet snakeden_host",
      // An empty network that ends with the command.
      "unshare --net sh -c nft --file - && nft --stateless list table inet snakeden_host",
    ]),
  );
});

test("a package counts when it's whole, or when another one provides it", async () => {
  toml =
    'packages = ["bash", "mail-transport-agent", "nano", "vim", "editor"]\n';
  const { changes } = await look();
  expect(changes).toMatchObject([
    { title: "Install the package nano" },
    {
      title: "Install the package vim",
      details: ["Only a part of it is installed."],
    },
    { title: "Install the package editor" },
  ]);
});

test("automatic updates count by what Debian really does", async () => {
  toml = '[updates]\nautomatic = "security"\n';
  expect((await look()).titles).toEqual([]);

  const details = async () => (await look()).changes[0]?.details;
  answers["systemctl show"] = timersOn.replace("=enabled", "=disabled");
  expect(await details()).toEqual(["The timers of apt are off."]);
  answers["systemctl show"] = timersOn;
  answers["apt-config dump"] = aptConfig.replace(/.*-security.*\n/, "");
  expect(await details()).toEqual(["Security updates are left out."]);
  answers["apt-config dump"] = `${aptConfig}APT::Periodic::Enable "0";\n`;
  expect(await details()).toEqual([
    "Debian doesn't look for updates by itself.",
  ]);
  answers["apt-config dump"] = aptConfig;
  answers["dpkg-query --show"] = "bash\tinstalled\t\n";
  expect(await details()).toEqual([
    "The package unattended-upgrades isn't installed.",
  ]);

  toml = '[updates]\nautomatic = "off"\n';
  expect((await look()).titles).toEqual([]);
  delete answers["dpkg-query --show"];
  expect((await look()).titles).toEqual(["Turn off automatic updates"]);
});

test("older systems are only kept where that works, and what doesn't go back is named", async () => {
  toml = '[updates]\nautomatic = "off"\nsnapshots = 5\n';
  answers["apt-config dump"] = "";
  answers["sh -s check"] = "The system isn't on Btrfs.\n";
  expect(await look()).toMatchObject({
    titles: [],
    problems: [
      "snapshots in [updates] of machine.toml doesn't work here. The system isn't on Btrfs.",
    ],
  });

  answers["sh -s check"] = "";
  answers["sh -s mixed"] = "/var/lib/docker\n/home\n";
  const { changes, titles } = await look();
  expect(titles).toEqual(["Keep the system before updates"]);
  expect(changes[0]).toMatchObject({
    details: [
      "The newest 5 stay, and the machine can start each of them.",
      "These folders don't go back with the system: /var/lib/docker, /home",
    ],
    warning: "Docker and all apps stop for a moment.",
  });

  put("etc/snakeden/system-failed", "");
  expect((await look()).problems).toEqual([
    expect.stringContaining("before the last update couldn't be kept."),
  ]);

  // Nobody asks for them any more, and two are there.
  toml = "";
  put("etc/snakeden/system", "5\n");
  answers[`${join(root, "helpers/system")} list`] =
    "20260301-120000\t2026-03-01T12:00:00Z\t6.12.74\tan update\n20260302-120000\t2026-03-02T12:00:00Z\t6.12.75\tan update\n";
  expect((await look()).changes).toMatchObject([
    {
      title: "Stop keeping the system before updates",
      details: ["Older systems that are deleted: 2"],
    },
  ]);
});

test("only an older system that is still there can come back", async () => {
  const paths = { helpers: join(root, "helpers") };
  const program = join(root, "helpers/system");
  answers[`${program} list`] =
    "a\t2026-03-01T12:00:00Z\t6.12.74\tan update\nb\t2026-03-02T12:00:00Z\t6.12.75\tan update\n";
  answers[`${program} back`] = "";
  expect((await keptSystems(run, paths)).map(({ id }) => id)).toEqual([
    "b",
    "a",
  ]);
  await expect(startOlder("c", run, paths)).rejects.toThrow("isn't there");
  expect(commands).not.toContain(`${program} back c`);
  await startOlder("a", run, paths);
  expect(commands.at(-1)).toBe(`${program} back a`);
});

test("a kernel without ZFS is named, with the one that starts instead", async () => {
  const paths = { helpers: join(root, "helpers") };
  const program = join(root, "helpers/system");
  expect(await nextKernel(run, paths)).toBeUndefined();
  answers[`${program} kernel`] = "6.12.75\tready\t\n";
  expect(await nextKernel(run, paths)).toEqual({ version: "6.12.75" });
  answers[`${program} kernel`] = "6.12.75\tzfs\t6.12.74\n";
  expect(await nextKernel(run, paths)).toEqual({
    ...{ version: "6.12.75", lacks: "zfs", instead: "6.12.74" },
  });
});

test("a computer with Secure Boot can't load ZFS, and hears what to do", async () => {
  toml = 'pools = ["tank"]\n';
  answers["dpkg-query --show"] = [
    ...["linux-image-amd64", "linux-headers-amd64"],
    ...["zfs-dkms", "zfsutils-linux", "zfs-zed"],
  ]
    .map((name) => `${name}\tinstalled\t\n`)
    .join("");
  answers["uname -r"] = "6.12.74\n";
  put("modules/6.12.74/updates/dkms/zfs.ko.xz", "");
  answers["modprobe zfs"] = {
    code: 1,
    error:
      "modprobe: ERROR: could not insert 'zfs': Key was rejected by service\n",
  };
  const { id } = await settings(testChanger()).look();
  const { failed } = await settings(testChanger()).apply(id);
  expect(failed).toContainEqual({
    topic: "pools",
    title: "Start ZFS",
    problem:
      "ZFS can't load while Secure Boot is on. Turn off Secure Boot in the firmware of this machine, and apply again.",
  });
});

test("SSH counts by what sshd makes of all its files", async () => {
  toml = "[ssh]\npassword_login = false\nroot_login = true\n";
  expect((await look()).titles).toEqual([
    "Turn off SSH sign-in with a password",
  ]);
  const off = sshd.replace(
    "passwordauthentication yes",
    "passwordauthentication no",
  );
  answers["/usr/sbin/sshd -T"] = off;
  expect((await look()).titles).toEqual([]);

  // PAM asks for the password another way.
  const throughPam = off.replace(
    "kbdinteractiveauthentication no",
    "kbdinteractiveauthentication yes",
  );
  answers["/usr/sbin/sshd -T"] = throughPam;
  expect((await look()).titles).toHaveLength(1);
  // The password alone isn't enough then.
  answers["/usr/sbin/sshd -T"] = throughPam.replace(
    "authenticationmethods any",
    "authenticationmethods publickey,keyboard-interactive:pam",
  );
  expect((await look()).titles).toEqual([]);

  toml = "[ssh]\npassword_login = true\nroot_login = false\n";
  answers["/usr/sbin/sshd -T"] = off;
  expect((await look()).titles).toEqual([
    "Turn on SSH sign-in with a password",
    "Turn off SSH sign-in as root",
  ]);
});

test("warns when nobody could sign in any more", async () => {
  const changer = testChanger();
  const warnings = async () =>
    (await look(changer)).changes.map(({ warning = "" }) =>
      warning.includes("found no SSH key"),
    );
  toml = "[ssh]\npassword_login = false\n";
  expect(await warnings()).toEqual([false]);
  // The only key is that of root.
  toml = "[ssh]\npassword_login = false\nroot_login = false\n";
  expect(await warnings()).toEqual([true, false]);
  put(
    "etc/passwd",
    "root:x:0:0:root:/root:/bin/bash\nalex:x:1000:1000::/home/alex:/bin/bash\n",
  );
  put("home/alex/.ssh/authorized_keys", "# nothing yet\n");
  expect(await warnings()).toEqual([true, false]);
  put("home/alex/.ssh/authorized_keys", "ssh-ed25519 AAAA key\n");
  expect(await warnings()).toEqual([false, false]);
});

test("names a Match block that lets somebody in anyway", async () => {
  toml = "[ssh]\npassword_login = false\nroot_login = false\n";
  answers["/usr/sbin/sshd -T"] = sshd
    .replace("passwordauthentication yes", "passwordauthentication no")
    .replace("permitrootlogin without-password", "permitrootlogin no");
  put(
    "etc/ssh/sshd_config",
    "Include /etc/ssh/sshd_config.d/*.conf\nPasswordAuthentication yes\n",
  );
  expect(await look()).toMatchObject({ titles: [], problems: [] });
  put(
    "etc/ssh/sshd_config.d/office.conf",
    "Match Address 192.0.2.0/24\n  PasswordAuthentication yes\nMatch all\nPermitRootLogin yes\n",
  );
  expect((await look()).problems).toEqual([
    '/etc/ssh/sshd_config.d/office.conf, line 2, has "PasswordAuthentication yes" in a Match block, which goes against [ssh] in machine.toml for some sign-ins. Remove it there.',
  ]);
});

test("reads the settings of SSH also while a socket waits for visitors", async () => {
  toml = "[ssh]\npassword_login = false\n";
  const missing = {
    code: 255,
    error: "Missing privilege separation directory: /run/sshd\n",
  };
  answers["/usr/sbin/sshd -T"] = missing;
  answers["/usr/sbin/sshd -G"] = sshd;
  expect((await look()).titles).toEqual([
    "Turn off SSH sign-in with a password",
  ]);
  answers["/usr/sbin/sshd -G"] = { code: 1, error: "unknown option -- G\n" };
  expect(await look()).toMatchObject({
    titles: [],
    problems: ["The SSH server is off, so its settings can't be compared."],
  });
});

test("compares the file of the firewall and what Linux has loaded", async () => {
  toml = '[firewall]\nincoming = "closed"\n';
  const changer = testChanger();
  const loaded = "table inet snakeden_host {\n}\n";
  const list = "nft --stateless list table inet snakeden_host";
  answers["unshare --net"] = loaded;
  expect((await look(changer)).changes).toMatchObject([
    {
      title: "Close incoming ports",
      warning: expect.stringContaining("keep the changes"),
    },
  ]);
  answers[list] = loaded;
  // Gone after a restart.
  expect((await look(changer)).titles).toEqual(["Change the firewall rules"]);
  put(
    "etc/nftables.d/snakeden-host.nft",
    `# From SnakeDen\n${changer.firewallRules({ ports: [], shares: [], exports: [] })}`,
  );
  expect((await look(changer)).titles).toEqual([]);
  answers[list] = loaded.replace("}", "\tchain mine {\n\t}\n}");
  expect((await look(changer)).titles).toEqual(["Change the firewall rules"]);

  answers[list] = {
    code: 1,
    error: "Error: Could not process rule: Operation not permitted\n",
  };
  expect(await look(changer)).toMatchObject({
    titles: [],
    problems: [
      "Couldn't read the firewall. nft says: Error: Could not process rule: Operation not permitted",
    ],
  });
});

test("ports without a closed firewall are a problem", async () => {
  toml = 'ports = ["53/udp"]\n';
  expect(await look()).toMatchObject({
    titles: [],
    problems: [expect.stringContaining("does nothing here without [firewall]")],
  });
  toml += '[firewall]\nincoming = "closed"\n';
  expect(await look()).toMatchObject({
    problems: [],
    changes: [
      {
        details: [
          "SSH, Tailscale and the ports of apps stay open.",
          "Every other port closes, also those of containers that SnakeDen hasn't started.",
          "53/udp stays open for everybody.",
        ],
      },
    ],
  });
});

test("rules that machine.toml doesn't have any more are shown, and only a person removes them", async () => {
  toml = "";
  const file = "etc/nftables.d/snakeden-host.nft";
  put(file, "table inet snakeden_host {\n}\n");
  // Somebody else has written it.
  expect((await look(testChanger())).titles).toEqual([]);
  put(file, `${header}table inet snakeden_host {\n}\n`);
  expect((await look(testChanger())).titles).toEqual([
    "Remove the firewall rules of SnakeDen",
  ]);
  expect((await look()).titles).toEqual([]);
});

test("the same goes for SnakeDen's settings of SSH and of updates", async () => {
  const lines = "PasswordAuthentication no\nPermitRootLogin no\n";
  put("etc/ssh/sshd_config.d/00-snakeden.conf", header + lines);
  put("etc/apt/apt.conf.d/zz-snakeden", header);
  expect((await look()).titles).toEqual([]);
  const { titles, changes } = await look(testChanger());
  expect(titles).toEqual([
    "Remove SnakeDen's settings for automatic updates",
    "Remove SSH settings of SnakeDen",
  ]);
  expect(changes[1]!.warning).toContain("keep the changes");

  // One of the two is still wanted.
  toml = "[ssh]\nroot_login = false\n";
  answers["/usr/sbin/sshd -T"] = sshd.replace("without-password", "no");
  expect((await look(testChanger())).changes.at(-1)!.details![0]).toBe(
    "machine.toml doesn't have these any more: PasswordAuthentication no.",
  );
  toml = "[ssh]\npassword_login = false\nroot_login = false\n";
  answers["/usr/sbin/sshd -T"] = sshd
    .replace("without-password", "no")
    .replace("passwordauthentication yes", "passwordauthentication no");
  expect((await look(testChanger())).titles).not.toContain(
    "Remove SSH settings of SnakeDen",
  );
});

test("one part that can't be read doesn't hide the others", async () => {
  toml = everything;
  answers["apt-config dump"] = { code: 100, error: "E: Syntax error\n" };
  const { titles, problems } = await look();
  expect(titles).toContain("Install the package restic");
  expect(titles).toContain("Close incoming ports");
  expect(problems).toEqual([
    expect.stringContaining("Couldn't read the settings of automatic updates."),
  ]);
});

test("applies exactly what was seen, in order, and goes on after a failure", async () => {
  toml = everything;
  const changer = testChanger();
  const change = changer.change;
  changer.change = async (topic, ...rest) => {
    await change(topic, ...rest);
    if (topic === "ssh") throw new Error("a surprise");
  };
  const own = settings(changer);
  const { id, isOnlyShown } = await own.look();
  expect(isOnlyShown).toBeUndefined();
  await expect(own.apply("another")).rejects.toThrow("Something else differs");
  expect(changer.asked).toEqual([]);

  const { done, failed } = await own.apply(id);
  expect(changer.asked).toEqual([
    "packages: Install the package restic",
    "ssh: Turn off SSH sign-in with a password, Turn off SSH sign-in as root",
    "firewall: Close incoming ports",
  ]);
  expect(done).toEqual(["Install the package restic", "Close incoming ports"]);
  expect(failed).toMatchObject([
    { topic: "ssh", title: "Turn off SSH sign-in with a password" },
    { topic: "ssh", title: "Turn off SSH sign-in as root" },
  ]);
  expect(JSON.stringify(failed)).not.toContain("a surprise");
});

test("moves no data while another change waits for somebody", async () => {
  toml =
    '[updates]\nautomatic = "off"\nsnapshots = 5\n[firewall]\nincoming = "closed"\n';
  answers["apt-config dump"] = "";
  answers["sh -s check"] = "";
  answers["sh -s mixed"] = "/home\n";
  const changer = testChanger();
  const change = changer.change;
  changer.change = async (topic, ...rest) => {
    await change(topic, ...rest);
    if (topic === "firewall") changer.on = { titles: [], until: "2026" };
  };
  const own = settings(changer);
  const { done, failed } = await own.apply((await own.look()).id);
  expect(changer.asked).toEqual(["firewall: Close incoming ports"]);
  expect(done).toEqual(["Close incoming ports"]);
  expect(failed).toEqual([
    expect.objectContaining({
      title: "Keep the system before updates",
      problem: expect.stringContaining("snakeden keep"),
    }),
  ]);
});

test("never undoes automatically what somebody has changed", async () => {
  toml = everything;
  const changer = testChanger();
  const own = settings(changer);
  const nothing = { done: [], failed: [] };
  expect(await own.repair()).toEqual(nothing);
  expect(await own.recover()).toEqual(nothing);
  await own.tend();
  expect(changer.asked).toEqual([]);
  expect(commands).toEqual([]);
});

test("a change on trial is told until somebody keeps it", async () => {
  const changer = testChanger();
  const own = settings(changer);
  await expect(own.keep()).rejects.toThrow("No changes are waiting");
  const trial = {
    titles: ["Close incoming ports"],
    until: "2027-01-02T14:35:00.000Z",
  };
  changer.on = trial;
  expect((await own.state()).trial).toEqual(trial);
  await own.keep();
  expect(changer.asked).toEqual(["keep"]);
  expect((await own.state()).trial).toBeUndefined();
});
