import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  cpSync,
  createReadStream,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveGithub } from "./whole-system.github.ts";
import { machineId, wholeSystem, type WholeSystem } from "./whole-system.ts";

// Changes the SSH, the firewall and the packages of a real Debian 13 in a VM, locks itself out, and pulls the
// plug. A container can't show what happens at the start of a machine. It needs /dev/kvm, qemu-system-x86,
// qemu-utils, mtools, dosfstools and 2 GB of memory:
//
//   bun scripts/build-agent.ts --only x64
//   DEBIAN_VM_TEST=undo bun test src/debian-changes.hosts.test.ts
//
// "undo" is about changes that somebody keeps or not, "updates" about packages, kernels and the real agent.
// Each takes about ten minutes, and "all" does one after the other in the same VM.
// Only one can run at a time, because the ports are always the same.
// DEBIAN_VM_IMAGE is an image that is here already, and DEBIAN_VM_KEEP=1 leaves the folder for a look.

const parts = ["undo", "updates"] as const;
const part = process.env.DEBIAN_VM_TEST;
if (part && ![...parts, "all"].includes(part)) {
  throw new Error(`DEBIAN_VM_TEST is one of ${parts.join(", ")} and all.`);
}
const testOf = (name: (typeof parts)[number]) =>
  test.skipIf(part !== name && part !== "all");
const undoTest = testOf("undo");
const updateTest = testOf("updates");

const source =
  "https://cloud.debian.org/images/cloud/trixie/latest/debian-13-genericcloud-amd64.qcow2";
const minute = 60_000;
/** Enough to sign in again, and short enough to wait for. */
const trialSeconds = 20;
const ports = {
  ssh: 22,
  app: 18_080,
  host: 18_081,
  other: 18_082,
  own: 18_083,
  /** An app that comes from the config repo. */
  git: 18_084,
};
/** On this computer, for each port of the VM. */
const outside = (port: number) => 20_000 + (port % 10_000);
const monitorPort = 29_999;
const password = "test-password";
const token = "a-token-that-can-read";
/** It listens to nobody for a few milliseconds, in which the next command would come. */
const reloadSsh = "systemctl reload ssh; sleep 1";

const toml = (more = "") => `packages = ["htop"]
ports = ["${ports.own}/tcp"]
[updates]
automatic = "security"
[ssh]
password_login = false
root_login = false
${more || '[firewall]\nincoming = "closed"\n'}`;

type Result = { code: number; out: string };
async function start(
  command: string[],
  {
    input,
    ms = 5 * minute,
    env = {},
  }: {
    input?: Uint8Array | string;
    ms?: number;
    env?: Record<string, string>;
  } = {},
): Promise<Result> {
  const child = Bun.spawn(command, {
    stdin: input === undefined ? "ignore" : Buffer.from(input),
    ...{ stdout: "pipe", stderr: "pipe", timeout: ms },
    env: { ...process.env, ...env },
  });
  const [out, error] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  return { code: await child.exited, out: `${out}${error}`.trim() };
}
async function must(...command: string[]): Promise<string> {
  const { code, out } = await start(command);
  if (code !== 0) throw new Error(`${command.join(" ")}\n${out}`);
  return out;
}

async function getImage(folder: string): Promise<string> {
  const { DEBIAN_VM_IMAGE } = process.env;
  if (DEBIAN_VM_IMAGE) return DEBIAN_VM_IMAGE;
  const path = join(folder, "debian.qcow2");
  const sums = await (
    await fetch(source.replace(/[^/]+$/, "SHA512SUMS"))
  ).text();
  await must("curl", "-fsSL", "--retry", "3", "--output", path, source);
  const hash = createHash("sha512");
  for await (const part of createReadStream(path)) hash.update(part);
  const wanted = `${hash.digest("hex")}  ${source.split("/").at(-1)}`;
  if (!sums.split("\n").includes(wanted)) {
    throw new Error("The image of Debian isn't the one that Debian names.");
  }
  return path;
}

describe.skipIf(!part)("a Debian in a VM", () => {
  let folder: string;
  let vm: Bun.Subprocess;
  let system: WholeSystem | undefined;
  let github: Awaited<ReturnType<typeof serveGithub>> | undefined;

  const ssh = (user = "admin") => [
    ...["ssh", "-q", "-F", "none", "-p", `${outside(ports.ssh)}`],
    ...["-o", "StrictHostKeyChecking=no", "-o", "ConnectTimeout=4"],
    ...["-o", "UserKnownHostsFile=/dev/null", "-o", "IdentitiesOnly=yes"],
    ...["-i", join(folder, "key"), `${user}@127.0.0.1`],
  ];
  /** As root on the machine. */
  const attempt = (script: string, input: Uint8Array | string = "") =>
    start([...ssh(), `sudo sh -c '${script.replaceAll("'", `'\\''`)}'`], {
      input,
    });
  async function on(script: string, input?: Uint8Array | string) {
    const { code, out } = await attempt(script, input);
    if (code !== 0) throw new Error(`${script}\nended with ${code}\n${out}`);
    return out;
  }
  async function untilUp(ms = 2 * minute) {
    for (const end = performance.now() + ms; ;) {
      if ((await attempt("true")).code === 0) return;
      if (vm.exitCode !== null) {
        throw new Error("QEMU has ended. Maybe another one uses its ports.");
      }
      if (performance.now() > end) {
        throw new Error(
          `The VM can't be reached.\n${readFileSync(join(folder, "serial.log"), "utf8").slice(-3000)}`,
        );
      }
      await Bun.sleep(500);
    }
  }
  /** What the program for the test answers. */
  async function child(command: string, before = "", input = toml()) {
    const { out } = await attempt(
      `cat > /root/machine.toml; ${before} TRIAL_SECONDS=${trialSeconds} child ${command} 2>/tmp/steps`,
      input,
    );
    try {
      return JSON.parse(out.split("\n").at(-1)!);
    } catch {
      throw new Error(`"${command}" said: ${out}`);
    }
  }
  const apply = (before = "", input = toml()) =>
    child("apply /root/machine.toml", before, input);
  const titles = async (input = toml()) =>
    (await child("look /root/machine.toml", "", input)).changes.map(
      ({ title }: { title: string }) => title,
    );
  /** Another computer in front of the machine. */
  const visit = async (port: number) =>
    (
      await start([
        "curl",
        "-s",
        "-m",
        "3",
        `http://127.0.0.1:${outside(port)}/`,
      ])
    ).out || "closed";
  const visitAll = async () => ({
    app: await visit(ports.app),
    host: await visit(ports.host),
    other: await visit(ports.other),
    own: await visit(ports.own),
  });
  const closed = { app: "page", host: "page", other: "closed", own: "page" };
  /** Everything that a change of SSH or the firewall touches, with owners and rights. */
  const traces = () =>
    on(
      `cd /etc && find ssh nftables.d snakeden systemd/system/*snakeden* systemd/system/sysinit.target.wants ! -type d -printf "%p %y %m %U %G %l\\n" 2>/dev/null | sort
      find ssh nftables.d systemd/system/*snakeden* -type f -exec sha256sum {} + 2>/dev/null | sort
      sshd -T | grep -E "^(passwordauth|kbdinter|permitroot)"
      nft --stateless list table inet snakeden_host 2>&1 | grep -v "^Error\\|\\^"
      systemctl is-active ssh.service`,
    );
  /** A computer of GitHub that has just started this machine again can take some seconds to begin with it. */
  const untilUndone = async (expected: string) => {
    await Bun.sleep((trialSeconds + 2) * 1000);
    const end = performance.now() + 20_000;
    while (performance.now() < end && (await traces()) !== expected) {
      await Bun.sleep(1_000);
    }
    const late = Math.round((performance.now() - end) / 1000 + 22);
    if (late > 4) {
      const units = "-u snakeden-debian-undo.timer -u snakeden-debian-undo";
      const log = await on(
        `journalctl -o short-precise --no-pager ${units} | tail -8; uptime`,
      );
      console.log(`Undone ${late} seconds after the end of the time:\n${log}`);
    }
    expect(await traces()).toBe(expected);
  };
  /** Those of Docker, with names of containers and not with their addresses, which change with a start. */
  const dockerRules = async () =>
    (
      await on(
        "nft --stateless list table ip nat; nft --stateless list table ip filter",
      )
    )
      .replace(/counter packets \d+ bytes \d+/g, "counter")
      .replace(/172\.17\.0\.\d+/g, "container")
      // Docker starts the containers in any order.
      .split("\n")
      .sort()
      .join("\n");
  const isLockedOut = async () => (await attempt("true")).code !== 0;
  const monitor = (command: string) =>
    new Promise<void>((resolve, reject) => {
      const line = connect(monitorPort, "127.0.0.1");
      line.once("error", reject);
      line.once("data", () => line.end(`${command}\n`));
      line.once("close", () => resolve());
      line.resume();
    });
  async function boot(containers = 4) {
    const wasUp = await on("cat /proc/sys/kernel/random/boot_id").catch(
      () => "",
    );
    return async () => {
      for (;;) {
        await untilUp();
        const now = await attempt("cat /proc/sys/kernel/random/boot_id");
        if (now.code === 0 && now.out !== wasUp) break;
        await Bun.sleep(500);
      }
      await on(
        `for i in $(seq 60); do [ $(docker ps -q 2>/dev/null | wc -l) = ${containers} ] && exit; sleep 1; done; exit 1`,
      );
    };
  }
  async function restart(containers?: number) {
    const again = await boot(containers);
    await attempt("systemctl reboot");
    await again();
  }

  beforeAll(async () => {
    // Always a new one inside, because it's deleted at the end.
    folder = mkdtempSync(
      join(process.env.DEBIAN_VM_FOLDER ?? tmpdir(), "debian-vm-"),
    );
    const at = (name: string) => join(folder, name);
    const image = await getImage(folder);
    await must("ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", at("key"));
    writeFileSync(at("meta-data"), "instance-id: test\nlocal-hostname: test\n");
    writeFileSync(
      at("user-data"),
      `#cloud-config
users:
  - name: admin
    shell: /bin/bash
    sudo: ALL=(ALL) NOPASSWD:ALL
    lock_passwd: false
    ssh_authorized_keys: ["${readFileSync(at("key.pub"), "utf8").trim()}"]
ssh_pwauth: true
chpasswd: { expire: false, users: [{ name: admin, password: ${password}, type: text }] }
`,
    );
    await must("truncate", "-s", "2M", at("seed.img"));
    await must("mkfs.vfat", "-n", "CIDATA", at("seed.img"));
    const files = ["user-data", "meta-data"].map(at);
    await must("mcopy", "-i", at("seed.img"), ...files, "::");
    await must(
      ...["qemu-img", "create", "-q", "-f", "qcow2", "-F", "qcow2"],
      ...["-b", image, at("disk.qcow2"), "12G"],
    );
    const forwards = Object.values(ports).map(
      (port) => `hostfwd=tcp:127.0.0.1:${outside(port)}-:${port}`,
    );
    vm = Bun.spawn(
      [
        ...["qemu-system-x86_64", "-machine", "q35,accel=kvm", "-cpu", "host"],
        ...["-smp", "2", "-m", "2048", "-display", "none"],
        ...["-drive", `file=${at("disk.qcow2")},if=virtio`],
        ...["-drive", `file=${at("seed.img")},if=virtio,format=raw`],
        ...["-netdev", `user,id=net,${forwards.join()}`],
        ...["-device", "virtio-net,netdev=net,romfile="],
        ...["-serial", `file:${at("serial.log")}`],
        ...["-monitor", `tcp:127.0.0.1:${monitorPort},server,nowait`],
      ],
      { stdout: "ignore", stderr: "inherit" },
    );
    await untilUp(4 * minute);
    await on("cloud-init status --wait >/dev/null || true");
    await must(
      ...["bun", "build", "--compile", "--target=bun-linux-x64-baseline"],
      join(import.meta.dir, "agent/machine/debian-change-child.ts"),
      ...["--outfile", at("child")],
    );
    await on(
      "gzip -d > /usr/local/bin/child && chmod 755 /usr/local/bin/child",
      Bun.gzipSync(readFileSync(at("child")), { level: 1 }),
    );
    // The machine has a Docker with four programs: an app of SnakeDen, one in the network of the machine, one
    // that somebody else has started, and one that stands for a program of the machine.
    await on(`export DEBIAN_FRONTEND=noninteractive
      apt-get update -q && apt-get install -yq --no-install-recommends docker.io docker-cli docker-compose docker-buildx nftables`);
    await on(`mkdir -p /srv/w /var/lib/snakeden/machine && echo page > /srv/w/index.html
      serve() { n=$1; p=$2; shift 2; docker run -d --name $n --restart unless-stopped -v /srv/w:/w "$@" busybox:1.37.0 httpd -f -p $p -h /w; }
      for i in 1 2 3 4 5; do docker pull -q busybox:1.37.0 && break; sleep 5; done
      serve app 80 -p ${ports.app}:80 && serve host ${ports.host} --network host &&
      serve other 80 -p ${ports.other}:80 && serve own ${ports.own} --network host`);
    for (const [app, port] of [
      ["app", ports.app],
      ["host", ports.host],
    ] as const) {
      const opening = { from: port, to: port, protocol: "tcp" };
      const rights = { openings: [opening], closings: [], waysOut: [] };
      await on(`child allow '${JSON.stringify({ app, ...rights })}'`);
    }
  }, 12 * minute);

  afterAll(async () => {
    await github?.stop(true);
    await system?.stop();
    vm?.kill();
    await vm?.exited;
    if (folder && !process.env.DEBIAN_VM_KEEP) {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  let before: string;
  let docker: string;
  let packages: string[];
  const readPackages = async () =>
    (
      await on(
        "dpkg-query -W -f '${db:Status-Abbrev}${Package}\\n' | sed -n 's/^ii *//p'",
      )
    ).split("\n");

  undoTest(
    "everything is open at first",
    async () => {
      before = await traces();
      docker = await dockerRules();
      packages = await readPackages();
      expect(before).toContain("passwordauthentication yes");
      expect(await visitAll()).toEqual({ ...closed, other: "page" });
    },
    minute,
  );

  undoTest(
    "rules that lock everybody out are undone in time",
    async () => {
      expect((await apply("SSH_PORT=2222")).failed).toEqual([]);
      expect(await isLockedOut()).toBe(true);
      await untilUp(minute);
      expect(await traces()).toBe(before);
      expect(await dockerRules()).toBe(docker);
      expect(await child("trial")).toEqual({});
      expect(
        await on("journalctl -u snakeden-debian-undo --no-pager"),
      ).toContain("Everything is as it was before the change.");
    },
    5 * minute,
  );

  undoTest(
    "they're undone also when the agent is killed in the middle",
    async () => {
      for (const seconds of [0.3, 0.6, 0.9, 1.2, 1.6]) {
        await attempt(
          `cd /; export SSH_PORT=2222 TRIAL_SECONDS=${trialSeconds}
        setsid child apply /root/machine.toml >/dev/null 2>&1 & p=$!; sleep ${seconds}; kill -9 $p`,
        );
        await Bun.sleep((trialSeconds + 3) * 1000);
        await untilUp(minute);
        // A new agent begins with this. Before the timer runs, nothing has changed, and it only cleans up.
        await child("recover");
        await Bun.sleep(2_000);
        expect(await traces()).toBe(before);
      }
    },
    8 * minute,
  );

  undoTest(
    "a restart undoes them before anybody could be locked out",
    async () => {
      const again = await boot();
      // The same line stays open for the restart, because no new one would be let in.
      await attempt(
        `SSH_PORT=2222 TRIAL_SECONDS=300 child apply /root/machine.toml; systemctl reboot`,
      );
      await again();
      expect(await traces()).toBe(before);
      expect(await child("trial")).toEqual({});
      expect(await visitAll()).toEqual({ ...closed, other: "page" });
    },
    5 * minute,
  );

  undoTest(
    "so does a power failure",
    async () => {
      const again = await boot();
      await attempt(
        "SSH_PORT=2222 TRIAL_SECONDS=300 child apply /root/machine.toml",
      );
      expect(await isLockedOut()).toBe(true);
      await monitor("system_reset");
      await again();
      expect(await traces()).toBe(before);
    },
    5 * minute,
  );

  undoTest(
    "two changes go back together, to what was there before the first",
    async () => {
      const onlySsh = toml(" ");
      expect((await apply("", onlySsh)).failed).toEqual([]);
      const first = await child("trial");
      expect((await apply("SSH_PORT=2222")).failed).toEqual([]);
      expect(first.titles).toHaveLength(2);
      expect(await isLockedOut()).toBe(true);
      await untilUp(minute);
      expect(await traces()).toBe(before);
    },
    3 * minute,
  );

  undoTest(
    "either somebody keeps a change or the time is over, and never both",
    async () => {
      const results = new Set<string>();
      for (const late of [-0.4, -0.1, 0, 0.1, 0.4]) {
        const [answer, state] = (
          await on(
            `cat > /root/machine.toml; export TRIAL_SECONDS=5; child apply /root/machine.toml >/dev/null 2>&1
          at=$(systemctl show snakeden-debian-undo.timer --property=NextElapseUSecMonotonic --value)
          export at; perl -MTime::HiRes=sleep,clock_gettime,CLOCK_MONOTONIC -e '
            my $s = 0; my %u = (min => 60, s => 1, ms => 0.001, us => 0.000001, h => 3600, d => 86400);
            while ($ENV{at} =~ /([\\d.]+)([a-z]+)/g) { $s += $1 * $u{$2} }
            my $t = $s - clock_gettime(CLOCK_MONOTONIC) - 0.15 + ${late}; sleep $t if $t > 0'
          child keep | tail -1; sleep 4
          [ -e /etc/nftables.d/snakeden-host.nft ] && [ -e /etc/ssh/sshd_config.d/00-snakeden.conf ] &&
            nft list table inet snakeden_host >/dev/null && echo new && exit
          echo old`,
            toml(),
          )
        ).split("\n");
        results.add(
          `${answer!.includes("error") ? "too late" : "kept"}, ${state}`,
        );
        if (state === "old") {
          expect(await traces()).toBe(before);
          continue;
        }
        await on(`rm /etc/nftables.d/* /etc/ssh/sshd_config.d/00-snakeden.conf
        rmdir /etc/nftables.d /etc/snakeden 2>/dev/null; systemctl disable -q snakeden-host-firewall
        rm /etc/systemd/system/snakeden-host-firewall.service; systemctl daemon-reload
        nft delete table inet snakeden_host; ${reloadSsh}`);
      }
      for (const result of results) {
        expect(["kept, new", "too late, old"]).toContain(result);
      }
    },
    4 * minute,
  );

  undoTest(
    "changes that somebody keeps close everything else",
    async () => {
      expect(await titles()).toContain("Close incoming ports");
      expect((await apply()).failed).toEqual([]);
      // A new line, as a person makes one to see whether it works.
      expect(await child("keep")).toEqual({});
      await Bun.sleep((trialSeconds + 2) * 1000);
      expect(await visitAll()).toEqual(closed);
      expect(await dockerRules()).toBe(docker);
      expect(await on("ls /etc/systemd/system")).not.toContain("debian-undo");
    },
    3 * minute,
  );

  undoTest(
    "a machine with only these settings gets nothing for pools, shares, VMs or older systems",
    async () => {
      expect(await on("stat -f -c %T /")).toBe("ext2/ext3");
      const added = (await readPackages()).filter(
        (name) => !packages.includes(name),
      );
      // The one of machine.toml, and what it needs itself.
      expect(added).toContain("htop");
      const needs = await on(
        "apt-cache depends --recurse --installed --no-suggests --no-recommends htop | grep '^[a-z]'",
      );
      for (const name of added) expect(needs.split("\n")).toContain(name);
      const files = await on(
        `find / -xdev -iname "*snakeden*" -not -path "/var/*" -not -path "/run/*" -not -path "/home/*" | sort`,
      );
      expect(files.split("\n")).toEqual([
        "/etc/nftables.d/snakeden-host-apps.nft",
        "/etc/nftables.d/snakeden-host.nft",
        "/etc/snakeden",
        "/etc/ssh/sshd_config.d/00-snakeden.conf",
        "/etc/systemd/system/snakeden-host-firewall.service",
        "/etc/systemd/system/sysinit.target.wants/snakeden-host-firewall.service",
      ]);
      expect(await on("find /etc/snakeden /usr/local/lib -type f")).toBe("");
    },
    minute,
  );

  undoTest(
    "only keys work for SSH then",
    async () => {
      // Without a key, ssh asks this program for the password.
      writeFileSync(join(folder, "ask"), `#!/bin/sh\necho ${password}\n`, {
        mode: 0o700,
      });
      const env = {
        ...{ SSH_ASKPASS: join(folder, "ask"), SSH_ASKPASS_REQUIRE: "force" },
        DISPLAY: ":0",
      };
      const command = [...ssh().filter((one) => one !== "-q"), "true"];
      const asks = command.flatMap((one) =>
        one === "-i" ? ["-o", "PubkeyAuthentication=no", "-i"] : [one],
      );
      const { code, out } = await start(asks, { env });
      expect(code).not.toBe(0);
      expect(out).toContain("Permission denied (publickey)");
      await on("true");
    },
    minute,
  );

  undoTest(
    "containers reach the machine and the internet as before",
    async () => {
      const get = "wget -T 5 -qO-";
      expect(
        await on(`docker exec app ${get} http://172.17.0.1:${ports.own}/`),
      ).toBe("page");
      await on(`docker network create inner >/dev/null
      gate=$(docker network inspect inner --format "{{(index .IPAM.Config 0).Gateway}}")
      docker run --rm --network inner busybox:1.37.0 ${get} http://$gate:${ports.own}/
      docker run --rm --network inner busybox:1.37.0 nslookup debian.org
      docker network rm inner`);
    },
    minute,
  );

  undoTest(
    "a second time, nothing changes",
    async () => {
      const now = await traces();
      expect(await titles()).toEqual([]);
      expect(await apply()).toEqual({ done: [], failed: [] });
      expect(await child("trial")).toEqual({});
      expect(await traces()).toBe(now);
    },
    minute,
  );

  undoTest(
    "an app can open a port and close it again",
    async () => {
      const opening = { from: ports.other, to: ports.other, protocol: "tcp" };
      const allow = (openings: object[]) =>
        on(
          `child allow '${JSON.stringify({ app: "other", openings, closings: [], waysOut: [] })}'`,
        );
      await allow([opening]);
      expect(await visit(ports.other)).toBe("page");
      expect(await titles()).toEqual([]);
      await allow([]);
      expect(await visit(ports.other)).toBe("closed");
    },
    minute,
  );

  undoTest(
    "a kept change is still there after a restart and with a new Docker",
    async () => {
      await restart();
      expect(await visitAll()).toEqual(closed);
      expect(await titles()).toEqual([]);
      expect(await dockerRules()).toBe(docker);
      await on("systemctl restart docker; sleep 3");
      expect(await visitAll()).toEqual(closed);
    },
    5 * minute,
  );

  undoTest(
    "a new attempt goes back to what somebody has kept",
    async () => {
      const kept = await traces();
      expect(await titles(toml().replace(`${ports.own}/tcp`, "9/tcp"))).toEqual(
        ["Change the firewall rules"],
      );
      const other = toml().replace(`${ports.own}/tcp`, "9/tcp");
      expect((await apply("", other)).failed).toEqual([]);
      expect(await visit(ports.own)).toBe("closed");
      await untilUndone(kept);
      expect(await visit(ports.own)).toBe("page");
    },
    2 * minute,
  );

  undoTest(
    "nobody can turn off the last way in",
    async () => {
      const now = await traces();
      const root = `PermitRootLogin prohibit-password`;
      // All in one line to the machine, because there is no key for another one in the meantime.
      const answer = await on(
        `cat > /root/machine.toml
      cp /etc/ssh/sshd_config.d/00-snakeden.conf /root/ours
      rm /etc/ssh/sshd_config.d/00-snakeden.conf; echo "${root}" > /etc/ssh/sshd_config.d/10-test.conf
      mv /home/admin/.ssh/authorized_keys /root/key; systemctl reload ssh
      child apply /root/machine.toml 2>&1
      mv /root/key /home/admin/.ssh/authorized_keys; rm /etc/ssh/sshd_config.d/10-test.conf
      cp /root/ours /etc/ssh/sshd_config.d/00-snakeden.conf; ${reloadSsh}`,
        toml(),
      );
      expect(answer).toContain("no account that may sign in has an SSH key");
      expect(await traces()).toBe(now);
    },
    2 * minute,
  );

  undoTest(
    "another file of SSH that counts more is named, and nothing changes",
    async () => {
      await on(`mv /etc/ssh/sshd_config.d/00-snakeden.conf /root/ours
      echo "PermitRootLogin yes" > /etc/ssh/sshd_config.d/00-a.conf; ${reloadSsh}`);
      const { failed } = await apply();
      expect(failed[0].problem).toContain(
        "/etc/ssh/sshd_config.d/00-a.conf sets PermitRootLogin before SnakeDen's file",
      );
      expect(await child("trial")).toEqual({});
      expect(await on("ls /etc/ssh/sshd_config.d")).not.toContain(
        "00-snakeden",
      );
      await on(`rm /etc/ssh/sshd_config.d/00-a.conf
      mv /root/ours /etc/ssh/sshd_config.d/00-snakeden.conf; ${reloadSsh}`);
    },
    minute,
  );

  undoTest(
    "removing everything goes back too when nobody keeps it",
    async () => {
      const now = await traces();
      const less = 'packages = ["htop"]\n';
      expect(await titles(less)).toEqual([
        "Remove SSH settings of SnakeDen",
        "Remove the firewall rules of SnakeDen",
      ]);
      expect((await apply("", less)).failed).toEqual([]);
      expect(await visitAll()).toEqual({ ...closed, other: "page" });
      expect(await on("sshd -T")).toContain("passwordauthentication yes");
      await untilUndone(now);
      // With the ports of apps.
      expect(await visitAll()).toEqual(closed);
    },
    2 * minute,
  );

  undoTest(
    "automatic updates are off, or only those for security",
    async () => {
      const off = toml().replace('"security"', '"off"');
      expect(await titles(off)).toEqual(["Turn off automatic updates"]);
      expect((await apply("", off)).failed).toEqual([]);
      expect(await titles(off)).toEqual([]);
      expect((await apply()).done).toEqual([
        "Turn on automatic security updates",
      ]);
      const origins = (await on("apt-config dump"))
        .split("\n")
        .filter((line) => /(Origins-Pattern|Allowed-Origins):: /.test(line));
      expect(origins).toHaveLength(2);
      for (const line of origins)
        expect(line).toContain("label=Debian-Security");
      const said = await on("unattended-upgrade --dry-run --debug 2>&1");
      expect(said).toMatch(/Allowed origins are: .*Debian-Security/);
      expect(said).not.toMatch(/Allowed origins are: .*label=Debian[,\s]/);
    },
    3 * minute,
  );

  undoTest(
    "an installation goes on without the agent",
    async () => {
      const more = toml().replace('"htop"', '"htop", "ncdu"');
      await attempt(
        `cat > /root/machine.toml; child apply /root/machine.toml >/dev/null 2>&1 & p=$!
      until systemctl is-active -q snakeden-apt; do sleep 0.05; done; kill -9 $p`,
        more,
      );
      await Bun.sleep(5_000);
      expect((await apply("", more)).failed).toEqual([]);
      expect(await titles(more)).toEqual([]);
    },
    3 * minute,
  );

  undoTest(
    "it waits for another program, but not forever",
    async () => {
      const more = toml().replace('"htop"', '"htop", "tree"');
      // Takes the lock in the way of apt.
      const hold = (seconds: number) =>
        `systemd-run -q --collect --expand-environment=no perl -e 'use Fcntl qw(F_SETLK F_WRLCK SEEK_SET); my $l = pack("s s x4 l! l! i x4", F_WRLCK, SEEK_SET, 0, 0, 0); open(F, ">", "/var/lib/dpkg/lock-frontend"); fcntl(F, F_SETLK, $l) or die; open(G, ">", "/var/lib/dpkg/lock"); fcntl(G, F_SETLK, $l) or die; sleep ${seconds}'; sleep 1;`;
      const { failed } = await apply(`${hold(15)} LOCK_MS=4000`, more);
      expect(failed[0].problem).toContain(
        "Another program is still installing",
      );
      await Bun.sleep(12_000);
      expect((await apply(hold(12), more)).failed).toEqual([]);
      expect(await on("cat /tmp/steps")).toContain("Waiting until another");
    },
    3 * minute,
  );

  undoTest(
    "an installation goes on after a power failure in the middle",
    async () => {
      const more = toml().replace('"htop"', '"htop", "emacs-nox"');
      await attempt(
        `cat > /root/machine.toml; setsid child apply /root/machine.toml >/dev/null 2>&1 &
      until grep -q " install emacs-common" /var/log/dpkg.log; do sleep 0.05; done; sleep 0.5; sync`,
        more,
      );
      const again = await boot();
      await monitor("system_reset");
      await again();
      expect(await on("dpkg --audit; ls /var/lib/dpkg/updates")).not.toBe("");
      // The page of the machine can still show what waits, and install it.
      console.log(
        `After the failure: ${JSON.stringify(await child("updates")).slice(0, 300)}`,
      );
      expect((await apply("", more)).failed).toEqual([]);
      expect(await on("dpkg --audit; ls /var/lib/dpkg/updates")).toBe("");
      await on("emacs --version");
      expect(await titles(more)).toEqual([]);
    },
    8 * minute,
  );

  updateTest(
    "SSH and the firewall are closed before the updates",
    async () => {
      expect((await apply()).failed).toEqual([]);
      if ((await child("trial")).titles) await child("keep");
      expect(await visitAll()).toEqual(closed);
      expect(await titles()).toEqual([]);
    },
    3 * minute,
  );

  updateTest(
    "updates never take away the kernel that runs",
    async () => {
      const kernels = () =>
        on(
          "dpkg-query -W -f '${Package} ${db:Status-Status}\\n' 'linux-image-6*' | grep ' installed' | sort",
        );
      const earlier = await kernels();
      const running = await on("uname -r");
      await on("child upgrade");
      const later = (await kernels()).split("\n");
      for (const one of earlier.split("\n")) expect(later).toContain(one);
      expect(await on("apt-get -s --with-new-pkgs upgrade")).not.toContain(
        "Inst",
      );
      await on(`test -e /boot/vmlinuz-${running}`);
      // Debian's own nightly work goes by the same rules.
      await on("unattended-upgrade; test -e /boot/vmlinuz-$(uname -r)");
      await restart();
      expect(await visitAll()).toEqual(closed);
      await on(`test -e /boot/vmlinuz-${running}`);
      console.log(
        `Kernels: ${later.join(", ")}. Before: ${running}, now: ${await on("uname -r")}`,
      );
    },
    10 * minute,
  );

  updateTest(
    "a new kernel that doesn't start leaves the one before to choose",
    async () => {
      const running = await on("uname -r");
      const reachable = await visitAll();
      const bad = "6.99.0+deb13-cloud-amd64";
      // The packages of Debian are signed for its own kernels, so this one comes from a folder. It has no
      // modules for the disk, and waits for it forever.
      await on(`mkdir -p /srv/repo/k/DEBIAN /srv/repo/k/boot /srv/repo/k/lib/modules/${bad} /srv/repo/m/DEBIAN && cd /srv/repo
      cp /boot/vmlinuz-${running} k/boot/vmlinuz-${bad}; cp /boot/config-${running} k/boot/config-${bad}
      about() { printf "Package: %s\\nVersion: 6.99.0-1\\nArchitecture: amd64\\nMaintainer: Test <test@example.org>\\nDescription: Test\\n" $1; }
      about linux-image-${bad} > k/DEBIAN/control
      { about linux-image-cloud-amd64; echo "Depends: linux-image-${bad}"; } > m/DEBIAN/control
      cat > k/DEBIAN/postinst <<END
#!/bin/sh
depmod ${bad} || true
DEB_MAINT_PARAMS="configure" run-parts --arg=${bad} --arg=/boot/vmlinuz-${bad} /etc/kernel/postinst.d
END
      printf "#!/bin/sh\\nDEB_MAINT_PARAMS=\\"\\$*\\" run-parts --arg=${bad} --arg=/boot/vmlinuz-${bad} /etc/kernel/postrm.d\\n" > k/DEBIAN/postrm
      chmod 755 k/DEBIAN/postinst k/DEBIAN/postrm
      for i in k m; do dpkg-deb --build -Znone $i $i.deb >/dev/null
        { cat $i/DEBIAN/control; echo "Filename: ./$i.deb"; echo "Size: $(stat -c %s $i.deb)"
          echo "SHA256: $(sha256sum $i.deb | cut -d" " -f1)"; echo; } >> Packages; done
      echo "deb [trusted=yes] file:/srv/repo ./" > /etc/apt/sources.list.d/test.list
      printf "GRUB_TERMINAL=\\"console serial\\"\\nGRUB_TIMEOUT=10\\nGRUB_TIMEOUT_STYLE=menu\\n" > /etc/default/grub.d/zz-test.cfg
      apt-get update -q`);
      await on("child upgrade");
      const { history } = await child("updates");
      expect(history.at(-1)).toMatchObject({
        by: "snakeden",
        packages: expect.arrayContaining([
          {
            name: "linux-image-cloud-amd64",
            from: expect.any(String),
            to: "6.99.0-1",
          },
          { name: `linux-image-${bad}`, to: "6.99.0-1" },
        ]),
      });

      const serial = () => readFileSync(join(folder, "serial.log"), "latin1");
      let seen = serial().length;
      const waitFor = async (text: RegExp, ms: number) => {
        for (const end = performance.now() + ms; ; await Bun.sleep(200)) {
          if (text.test(serial().slice(seen))) return;
          if (performance.now() > end) {
            throw new Error(
              `No ${text} in: ${serial().slice(seen).slice(-3000)}`,
            );
          }
        }
      };
      await attempt("systemctl reboot");
      await waitFor(/Gave up waiting for root|\(initramfs\)/, 3 * minute);
      expect(await isLockedOut()).toBe(true);

      // What a person does at the screen: "Advanced options", and there the second kernel.
      const again = await boot();
      seen = serial().length;
      await monitor("system_reset");
      await waitFor(/Advanced options/, minute);
      await monitor("sendkey down");
      await monitor("sendkey ret");
      await waitFor(/recovery mode/, minute);
      for (const key of ["down", "down", "ret"])
        await monitor(`sendkey ${key}`);
      await again();
      expect(await on("uname -r")).toBe(running);
      expect(await visitAll()).toEqual(reachable);
      // Whoever has chosen the older one doesn't hear that a restart is needed.
      expect(await child("restart-needed")).toEqual({});

      // Without the bad one, the machine starts by itself again. The older one stays also with autoremove.
      await on(`rm /etc/apt/sources.list.d/test.list /etc/default/grub.d/zz-test.cfg; apt-get update -q
      DEBIAN_FRONTEND=noninteractive apt-get remove -yq linux-image-${bad}`);
      await restart();
      expect(await on("uname -r")).toBe(running);
      await on("apt-get install -yq linux-image-cloud-amd64; rm -r /srv/repo");
    },
    12 * minute,
  );

  updateTest(
    "the machine restarts when somebody asks",
    async () => {
      const again = await boot();
      await attempt("child restart");
      await again();
      expect(existsSync(folder)).toBe(true);
      expect(await titles()).toEqual([]);
    },
    5 * minute,
  );

  updateTest(
    "the real agent takes its rules away again when a person wants that",
    async () => {
      // Debian does what "security" asks for already, and SnakeDen writes no file then.
      const off = toml().replace('"security"', '"off"');
      expect((await apply("", off)).failed).toEqual([]);
      system = await wholeSystem(
        {
          [`${machineId}/machine.toml`]: 'packages = ["htop"]\n',
          [`${machineId}/wiki/compose.yaml`]: `services:
  web:
    image: busybox:1.37.0
    command: ["httpd", "-f", "-p", "80", "-h", "/etc"]
    init: true
    restart: unless-stopped
    ports: ["${ports.git}:80"]
    networks: [proxy]
networks:
  proxy: { external: true }
`,
          [`${machineId}/wiki/app.toml`]: 'ports = ["80/tcp"]\n',
        },
        { machinesToken: token, patienceMs: 100_000 },
      );
      system.github.allow(token, "read");
      cpSync(
        join(import.meta.dir, "../dist/agent"),
        join(system.folder, "programs"),
        { recursive: true },
      );
      github = await serveGithub(folder, system.github.git, { port: 0 });
      const den = new URL(system.origin).port;
      // QEMU leads this address to the computer that runs the test.
      const outer = "10.0.2.2";
      await on(`cat > /etc/systemd/system/way.socket <<END
[Socket]
ListenStream=127.0.0.1:${den}
ListenStream=127.0.0.1:443
[Install]
WantedBy=sockets.target
END
cat > /etc/systemd/system/way.service <<END
[Service]
ExecStart=/usr/lib/systemd/systemd-socket-proxyd ${outer}:${den}
END
sed "s/^ListenStream=127.0.0.1:${den}//" /etc/systemd/system/way.socket > /etc/systemd/system/hub.socket
sed -i "/:443$/d" /etc/systemd/system/way.socket
sed "s/:${den}/:${github.port}/" /etc/systemd/system/way.service > /etc/systemd/system/hub.service
systemctl daemon-reload; systemctl enable -q --now way.socket hub.socket
echo "127.0.0.1 github.com" >> /etc/hosts`);
      await on(
        "cat > /usr/local/share/ca-certificates/test.crt && update-ca-certificates >/dev/null 2>&1",
        readFileSync(join(folder, "ca.pem")),
      );
      const invited = await system.post("/api/machines/invite", {
        name: "Home server",
      });
      const { command } = (await invited.json()) as { command: string };
      expect(await on(command)).toContain("Joined. This machine is connected.");
      await system.until(system.app("wiki"), "the app in Git");
      const said = await on("snakeden machine");
      expect(said).toContain("Remove the firewall rules of SnakeDen");
      expect(said).toContain("Remove SSH settings of SnakeDen");
      expect(said).toContain("Remove SnakeDen's settings for automatic");
      expect(await visitAll()).toEqual(closed);
      await on("snakeden apply");
      expect(await on("snakeden machine")).toContain("unless you keep it");
      await on("snakeden keep");
      expect(await visitAll()).toEqual({ ...closed, other: "page" });
      expect(await on("snakeden machine")).not.toContain("firewall");
      expect(await on("nft list tables")).not.toContain("snakeden_host");
      expect(await on("ls /etc/nftables.d")).toBe("");
      expect(await on("sshd -T")).toContain("passwordauthentication yes");
      expect(
        await on("ls /etc/ssh/sshd_config.d /etc/apt/apt.conf.d"),
      ).not.toContain("snakeden");
      expect(await titles("")).toEqual([]);
    },
    6 * minute,
  );

  updateTest(
    "the real agent closes the machine from the den, also when it's killed on the way",
    async () => {
      await on("snakeden update wiki");
      expect(await visit(ports.git)).not.toBe("closed");
      await system!.github.push("main", {
        [`${machineId}/machine.toml`]: toml(),
      });
      const source = await system!.applyAll();
      expect(await system!.change("/api/config/apply", source)).toMatchObject({
        status: "succeeded",
      });
      const waiting = await system!.until(
        ({ configSources }) => configSources[0]?.trial,
        "the changes that wait",
      );
      expect(waiting.titles).toEqual([
        "Turn off SSH sign-in with a password",
        "Turn off SSH sign-in as root",
        "Close incoming ports",
      ]);
      const all = { ...closed, git: true };
      const see = async () => ({
        ...(await visitAll()),
        git: (await visit(ports.git)) !== "closed",
      });
      expect(await see()).toEqual(all);
      await on("systemctl kill --signal=KILL snakeden-agent; sleep 8");
      expect(await on("snakeden machine")).toContain("unless you keep it");
      await on("snakeden keep");
      // A second look finds nothing.
      await system!.post("/api/config/check", { id: `agent:${machineId}` });
      await system!.until(
        ({ configSources: [one] }) =>
          one && !one.trial && one.changes.length === 0,
        "no differences any more",
      );
      expect(await titles()).toEqual([]);
      expect(await on("snakeden machine")).not.toMatch(/keep|Careful/);
      await restart(5);
      expect(await see()).toEqual(all);
      expect(await titles()).toEqual([]);
    },
    8 * minute,
  );

  updateTest(
    "the real agent undoes what nobody keeps, after five minutes",
    async () => {
      await system!.github.push("main", {
        [`${machineId}/machine.toml`]: toml().replace(
          `${ports.own}/tcp`,
          "9/tcp",
        ),
      });
      expect(
        await system!.change("/api/config/apply", await system!.applyAll()),
      ).toMatchObject({ status: "succeeded" });
      expect(await visit(ports.own)).toBe("closed");
      await on("systemctl stop snakeden-agent");
      // systemd reads its units again whenever a package is installed, which must not begin the time anew.
      await Bun.sleep(4 * minute);
      await on("systemctl daemon-reload");
      await Bun.sleep(minute + 5_000);
      expect(await visit(ports.own)).toBe("page");
      await on("systemctl start snakeden-agent");
      await system!.until(
        ({ configSources: [one] }) =>
          one &&
          !one.trial &&
          one.changes.some(
            ({ title }) => title === "Change the firewall rules",
          ),
        "the difference that is there again",
      );
    },
    8 * minute,
  );
});
