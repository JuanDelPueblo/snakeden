import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Run } from "../run.ts";
import { strangeSetting, updatesFile } from "./debian-change-apt.ts";
import { isUsableKey, sshFile } from "./debian-change-ssh.ts";
import { debianChanger } from "./debian-change.ts";
import { appRulesFile } from "./debian-firewall.ts";
import type { DebianWant } from "./debian-types.ts";

let root: string;
let calls: string[];
/** What a program answers. The first one that fits counts. */
let answers: [RegExp, Partial<Awaited<ReturnType<Run>>>][];
/** What sshd reads after SnakeDen's own file. */
let others: Record<string, string>;
let active: Set<string>;

const at = (path: string) => join(root, path);
function write(path: string, content: string) {
  mkdirSync(dirname(at(path)), { recursive: true, mode: 0o755 });
  writeFileSync(at(path), content);
}
const key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI someone\n";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "debian-change-"));
  [calls, answers, active] = [[], [], new Set(["ssh.service"])];
  others = {
    ...{ passwordauthentication: "yes", kbdinteractiveauthentication: "no" },
    ...{ permitrootlogin: "without-password", pubkeyauthentication: "yes" },
    authorizedkeysfile: ".ssh/authorized_keys .ssh/authorized_keys2",
  };
  const { uid, gid } = { uid: process.getuid!(), gid: process.getgid!() };
  write(
    "etc/passwd",
    `daemon:x:1:1::/usr/sbin:/usr/sbin/nologin\nsam:x:${uid}:${gid}::/home/sam:/bin/bash\n`,
  );
  write("etc/shadow", "sam:$y$hash:20000::::::\n");
  write("etc/group", `sam:x:${gid}:\nadmins:x:5000:sam\n`);
  write("etc/ssh/sshd_config", "Include /etc/ssh/sshd_config.d/*.conf\n");
  write("home/sam/.ssh/authorized_keys", key);
  for (const path of ["home/sam", "home/sam/.ssh"]) chmodSync(at(path), 0o755);
  chmodSync(at("home/sam/.ssh/authorized_keys"), 0o600);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** sshd takes the first value: of the command, then of SnakeDen's file, and then of all others. */
function effective(command: string[]): string {
  const given = command.flatMap((one, i) =>
    command[i - 1] === "-o" ? [one.replace("=", " ")] : [],
  );
  const own = existsSync(sshFile(at("etc")))
    ? readFileSync(sshFile(at("etc")), "utf8").split("\n")
    : [];
  const rows = [...given, ...own].flatMap((line) => {
    const [, name, value] = /^(\w+) (\S+)$/.exec(line) ?? [];
    return name ? [[name.toLowerCase(), value!] as const] : [];
  });
  const found = { ...others, ...Object.fromEntries(rows.toReversed()) };
  return Object.entries(found)
    .map(([name, value]) => `${name} ${value}\n`)
    .join("");
}

const run: Run = async (command) => {
  const said = command.join(" ");
  calls.push(said);
  const answer = answers.find(([pattern]) => pattern.test(said))?.[1];
  if (answer) return { code: 0, out: "", error: "", ...answer };
  if (said.startsWith("/usr/sbin/sshd -T")) {
    return { code: 0, out: effective(command), error: "" };
  }
  const unit = command.at(-1)!;
  if (/^systemctl (re)?start /.test(said)) active.add(unit);
  const state = active.has(unit) ? "active" : "inactive";
  const isShow = said.startsWith("systemctl show");
  return { code: 0, out: isShow ? `ActiveState=${state}\n` : "", error: "" };
};
const changer = () =>
  debianChanger({
    ...{ run, root, sshPorts: () => [22], pauseMs: 1, lockPatienceMs: 20 },
    paths: { etc: at("etc"), data: at("data"), run: at("run") },
  });
const nobody = () => {};
const want = (more: Partial<DebianWant>): DebianWant => ({
  ports: [],
  shares: [],
  exports: [],
  ...more,
});
const inUnit = () =>
  calls
    .filter((call) => call.startsWith("systemd-run"))
    .map((call) => call.split(" -- ").slice(1).join(" -- "));

describe("packages", () => {
  const install = (...packages: string[]) =>
    changer().change("packages", want({ packages }), ["Install"], nobody);
  beforeEach(() => {
    answers = [
      [
        /^dpkg-query/,
        {
          out: "bash\tinstalled\t\nhtop\tconfig-files\t\nexim4\tinstalled\tmail-transport-agent, x (= 1)\n",
        },
      ],
      [/^apt-cache/, { out: "htop:\n  Candidate: 3\ng++:\n  Candidate: 14\n" }],
    ];
  });

  test("installs only what is missing, and never removes anything", async () => {
    await install("bash", "htop", "mail-transport-agent", "g++");
    const last = inUnit().at(-1)!;
    expect(last).toStartWith("apt-get --yes --no-remove");
    expect(last).toContain("--force-confold");
    expect(last).toEndWith("install -- htop g++");
    const command = calls.find((call) => call.startsWith("systemd-run"))!;
    expect(command).toContain("--setenv=DEBIAN_FRONTEND=noninteractive");
    expect(command).not.toContain("--pipe");
    calls = [];
    await install("bash");
    expect(inUnit()).toEqual([]);
  });

  test("a name that Debian doesn't know never becomes a pattern", async () => {
    await expect(install("htop", "nothing.here")).rejects.toThrow(
      "Debian has no package called nothing.here",
    );
    await expect(install("htop-")).rejects.toThrow("isn't one of a package");
    await expect(install("--reinstall")).rejects.toThrow("isn't one");
    expect(inUnit().join()).not.toContain("install --");
  });

  test("waits for another program, but not forever", async () => {
    const lock = "E: Could not get lock /var/lib/dpkg/lock-frontend.";
    answers.unshift([/^systemd-run .*configure/, { code: 100, error: lock }]);
    await expect(install("htop")).rejects.toThrow(
      "Another program is still installing packages",
    );
    expect(inUnit().length).toBeGreaterThan(1);
  });

  test("says when something else would have to go", async () => {
    const error =
      "E: Packages need to be removed but remove is disabled.\nE: More";
    answers.unshift([/install -- htop$/, { code: 100, error }]);
    await expect(install("htop")).rejects.toThrow(
      "Couldn't install htop. Debian would remove other packages for it, so nothing was installed.",
    );
  });

  test("finishes first what was interrupted", async () => {
    answers.unshift(
      [/--configure -a$/, { code: 1, error: "dpkg: no" }],
      [
        /db:Status-Eflag/,
        {
          out: "bash\tok\tinstalled\nemacs:amd64\treinstreq\thalf-installed\n",
        },
      ],
    );
    await install("htop");
    expect(inUnit().map((call) => call.split(" ").at(-1))).toEqual([
      ...["-a", "emacs:amd64", "-a", "check", "install", "update", "htop"],
    ]);
    expect(inUnit()[1]).toContain("--reinstall install --");
  });
});

describe("updates", () => {
  test("never remove a package or restart the machine", async () => {
    await changer().installUpdates(nobody);
    const last = inUnit().at(-1)!;
    expect(last).toContain("--no-remove");
    expect(last).toContain("APT::Get::AutomaticRemove=false");
    expect(last).toEndWith("--with-new-pkgs upgrade");
    expect(calls.join("\n")).not.toMatch(/reboot|autoremove/);
  });

  test("a version that is gone is replaced by a newer one only after another look", async () => {
    const error = "E: Failed to fetch http://example.org/x.deb  404";
    answers = [[/with-new-pkgs upgrade$/, { code: 100, error }]];
    await expect(changer().installUpdates(nobody)).rejects.toThrow(
      "Look at the updates again.",
    );
    expect(inUnit().at(-1)).toBe("apt-get update");
  });

  test("the machine doesn't restart while packages are installed", async () => {
    active.add("apt-daily-upgrade.service");
    await expect(changer().restart()).rejects.toThrow("installing packages");
    active.clear();
    await changer().restart();
    expect(calls.at(-1)).toBe("systemctl reboot");
  });
});

describe("automatic updates", () => {
  const change = (automatic: "security" | "off") =>
    changer().change("updates", want({ updates: { automatic } }), [], nobody);
  const security = `APT::Periodic::Enable "1";
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "0";
APT::Periodic::Unattended-Upgrade "1";
Unattended-Upgrade::Automatic-Reboot "false";
Unattended-Upgrade::Remove-Unused-Kernel-Packages "false";
Unattended-Upgrade::Remove-New-Unused-Dependencies "false";
Unattended-Upgrade::Remove-Unused-Dependencies "false";
Unattended-Upgrade::Origins-Pattern "";
Unattended-Upgrade::Origins-Pattern:: "origin=Debian,codename=\${distro_codename},label=Debian-Security";
Unattended-Upgrade::Origins-Pattern:: "origin=Debian,codename=\${distro_codename}-security,label=Debian-Security";
`;
  beforeEach(() => {
    answers = [
      [/^dpkg-query/, { out: "unattended-upgrades\tinstalled\t\n" }],
      [/^apt-config/, { out: security }],
    ];
  });

  test("take only what closes a hole", async () => {
    await change("security");
    const text = readFileSync(updatesFile(at("etc")), "utf8");
    expect(text).toContain("#clear Unattended-Upgrade::Origins-Pattern;");
    expect(text).not.toContain("label=Debian;");
    expect(calls.at(-1)).toBe(
      "systemctl enable --now apt-daily.timer apt-daily-upgrade.timer",
    );
  });

  test("go back to Debian's settings when machine.toml doesn't have them any more", async () => {
    await change("security");
    await changer().change("updates", want({}), ["Remove"], nobody);
    expect(existsSync(updatesFile(at("etc")))).toBe(false);
  });

  test("other settings that count more are named, and the file goes again", async () => {
    answers[1]![1].out += `Unattended-Upgrade::Allowed-Origins:: "Other:stable";\n`;
    await expect(change("security")).rejects.toThrow(
      "sets Unattended-Upgrade::Origins-Pattern",
    );
    expect(existsSync(updatesFile(at("etc")))).toBe(false);
    expect(strangeSetting(security, "security")).toBeUndefined();
    expect(strangeSetting(security, "off")).toBe(
      "APT::Periodic::Unattended-Upgrade",
    );
  });
});

describe("SSH", () => {
  const change = (ssh: NonNullable<DebianWant["ssh"]>) =>
    changer().change("ssh", want({ ssh }), ["Change SSH"], nobody);
  const own = () =>
    readFileSync(sshFile(at("etc")), "utf8")
      .split("\n")
      .slice(1, -1);

  test("turns off passwords and root on trial, and lets everybody stay", async () => {
    await change({ passwordLogin: false, rootLogin: false });
    expect(own()).toEqual([
      ...["PasswordAuthentication no", "KbdInteractiveAuthentication no"],
      "PermitRootLogin no",
    ]);
    expect(calls).toContain("systemctl reload ssh.service");
    expect(calls.join("\n")).not.toMatch(/(restart|stop) ssh/);
    expect(changer().trial()?.titles).toEqual(["Change SSH"]);
  });

  test("root stays as Debian lets it in, and never gets a password by itself", async () => {
    await change({ rootLogin: true });
    expect(own()).toEqual(["PermitRootLogin prohibit-password"]);
    await changer().keep();
    rmSync(sshFile(at("etc")));
    others.permitrootlogin = "yes";
    await change({ rootLogin: true, passwordLogin: true });
    expect(own()).toEqual([
      "PasswordAuthentication yes",
      "PermitRootLogin yes",
    ]);
  });

  test("goes away on trial when machine.toml doesn't have it any more", async () => {
    await change({ passwordLogin: false, rootLogin: false });
    await changer().keep();
    await change({ rootLogin: false });
    expect(own()).toEqual(["PermitRootLogin no"]);
    await changer().keep();
    calls = [];
    await changer().change("ssh", want({}), ["Remove"], nobody);
    expect(existsSync(sshFile(at("etc")))).toBe(false);
    expect(calls).toContain("systemctl reload ssh.service");
    expect(changer().trial()?.titles).toEqual(["Remove"]);
  });

  test("what somebody else has written stays", async () => {
    const file = "etc/ssh/sshd_config.d/00-snakeden.conf";
    write(file, "PermitRootLogin no\n");
    await changer().change("ssh", want({}), ["Remove"], nobody);
    expect(existsSync(at(file))).toBe(true);
    expect(changer().trial()).toBeUndefined();
  });

  const refused = async (ssh: NonNullable<DebianWant["ssh"]>) => {
    await expect(change(ssh)).rejects.toThrow("Nobody could sign in");
    expect(existsSync(sshFile(at("etc")))).toBe(false);
    expect(changer().trial()).toBeUndefined();
  };

  test("refuses when nobody has a key that sshd takes", async () => {
    const keys = "home/sam/.ssh/authorized_keys";
    chmodSync(at(keys), 0o666);
    await refused({ passwordLogin: false });
    chmodSync(at(keys), 0o600);
    others.allowusers = "root alex";
    await refused({ passwordLogin: false });
    others.allowusers = "s*@192.0.2.*";
    await change({ passwordLogin: false });
    await changer().keep();
    rmSync(sshFile(at("etc")));
    others.denygroups = "admins";
    await refused({ passwordLogin: false });
    delete others.denygroups;
    write(keys, `# ${key}command="echo no" ${key}`);
    await refused({ passwordLogin: false });
    // With a password, somebody can still sign in when only root is turned off.
    await change({ rootLogin: false });
  });

  test("a key of root counts only while root may sign in", async () => {
    write("etc/passwd", "root:x:0:0:root:/root:/bin/bash\n");
    write("root/.ssh/authorized_keys", key);
    for (const path of ["root", "root/.ssh", "root/.ssh/authorized_keys"]) {
      chmodSync(at(path), 0o700);
    }
    await refused({ passwordLogin: false, rootLogin: false });
    // The files belong to whoever runs the test, and only root itself could have the right owner.
    if (process.getuid!() === 0) await change({ passwordLogin: false });
  });

  test("a file that comes before is named, and nothing changes", async () => {
    write("etc/ssh/sshd_config.d/00-a.conf", "PasswordAuthentication yes\n");
    let isOwnThere = false;
    answers = [
      [/^systemctl reload/, {}],
      [
        /sshd -T -o/,
        {
          out: "pubkeyauthentication yes\nauthorizedkeysfile .ssh/authorized_keys\n",
        },
      ],
      [/sshd -T$/, { out: "passwordauthentication yes\n" }],
    ];
    await change({ passwordLogin: false }).catch((error: Error) => {
      isOwnThere = existsSync(sshFile(at("etc")));
      expect(error.message).toContain(
        `${at("etc/ssh/sshd_config.d/00-a.conf")} sets PasswordAuthentication before`,
      );
    });
    expect(isOwnThere).toBe(false);
    expect(changer().trial()).toBeUndefined();
    expect.assertions(3);
  });

  test("a mistake that was there before stops everything", async () => {
    answers = [[/sshd -t$/, { code: 255, error: "line 3: Bad option" }]];
    await expect(change({ passwordLogin: false })).rejects.toThrow(
      "have a mistake already",
    );
  });

  test("knows keys from other lines", () => {
    expect(isUsableKey(key)).toBe(true);
    expect(isUsableKey(`from="192.0.2.1",no-pty ${key}`)).toBe(true);
    expect(isUsableKey(`sk-ssh-ed25519@openssh.com AAAAG me`)).toBe(true);
    expect(isUsableKey(`#${key}`)).toBe(false);
    expect(isUsableKey(`no-pty,command="echo Please" ${key}`)).toBe(false);
    expect(isUsableKey("hello")).toBe(false);
  });
});

describe("the firewall", () => {
  const change = (more: Partial<DebianWant> = {}) =>
    changer().change(
      "firewall",
      want({ firewall: { incoming: "closed" }, ...more }),
      ["Close incoming ports"],
      nobody,
    );
  const file = "etc/nftables.d/snakeden-host.nft";

  test("is loaded now and at each start, and shares its trial with SSH", async () => {
    const ssh = want({ ssh: { passwordLogin: false } });
    await changer().change("ssh", ssh, ["Change SSH"], nobody);
    await change();
    expect(readFileSync(at(file), "utf8")).toBe(
      changer().firewallRules(want({ firewall: { incoming: "closed" } })),
    );
    expect(calls).toContain(`nft --file ${at(file)}`);
    expect(calls).toContain(
      "systemctl enable --quiet snakeden-host-firewall.service",
    );
    expect(changer().trial()?.titles).toEqual([
      "Change SSH",
      "Close incoming ports",
    ]);
    expect(changer().firewallRules(want({}))).toBe("");
  });

  test("goes away on trial when machine.toml doesn't have it any more", async () => {
    await change();
    await changer().keep();
    const link = at(
      "etc/systemd/system/sysinit.target.wants/snakeden-host-firewall.service",
    );
    await changer().change("firewall", want({}), ["Remove"], nobody);
    expect(existsSync(at(file))).toBe(false);
    // An undo loads the rules again, and they read this one.
    expect(existsSync(appRulesFile(at("etc")))).toBe(true);
    expect(existsSync(link)).toBe(false);
    expect(calls).toContain("nft delete table inet snakeden_host");
    expect(changer().trial()?.titles).toEqual(["Remove"]);
    await changer().keep();
    expect(existsSync(appRulesFile(at("etc")))).toBe(false);
  });

  test("goes away again when the kernel doesn't take it", async () => {
    answers = [[/^nft --file/, { code: 1, error: "Error: no" }]];
    await expect(change()).rejects.toThrow("doesn't take the new rules");
    expect(existsSync(at(file))).toBe(false);
    expect(existsSync(appRulesFile(at("etc")))).toBe(false);
    expect(calls).toContain("nft delete table inet snakeden_host");
    expect(changer().trial()).toBeUndefined();
  });
});
