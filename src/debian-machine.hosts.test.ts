import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { addresses, DebianVm, start } from "./debian-vm.ts";

// A whole Debian machine in a VM: Btrfs under the system, ZFS pools on other disks, shares, a bridge, a UPS and
// a VM in the VM. It loses disks, its power, its network and its way to start, and comes back. src/debian-vm.ts
// says what it needs. Each part has a machine of its own and can run at the same time as the others:
//
//   DEBIAN_MACHINE_TEST=storage bun test src/debian-machine.hosts.test.ts
//
// The parts are "storage", "system", "vm" and "secure-boot". Without KVM, or with less than 4 GB of free memory, it can't work.

const part = process.env.DEBIAN_MACHINE_TEST;
const minute = 60_000;
type Change = { title: string; topic: string; details?: string[] };
type Look = { changes: Change[]; problems: { topic: string; text: string }[] };
type Applied = { done: string[]; failed: { title: string; problem: string }[] };
const secrets = { SECRETS: '{"SHARE_PASSWORD_SAM":"a-test-password"}' };
const router = "10.0.2.2";

const home = (more = "") => `pools = ["fast", "safe"]
ports = ["8000/tcp"]
[updates]
automatic = "security"
[firewall]
incoming = "closed"
[network]
address = "${addresses.own}/24"
gateway = "${router}"
dns = ["10.0.2.3"]
bridge = "br0"
[ups]
shutdown_after = 30
[[group]]
name = "users"
gid = 100
[[user]]
name = "sam"
uid = 1000
groups = ["users"]
[[snapshots]]
dataset = "safe/projects"
schedule = "0 3 * * *"
keep = 3
[[share]]
name = "Projects"
path = "/mnt/safe/projects"
users = ["sam"]
writable = true
[[export]]
path = "/mnt/safe/projects"
client = "${addresses.own}"
user = "sam"
${more}`;

/** What the machine needs before SnakeDen: Docker, as docs/debian.md asks for it. */
async function installDocker(vm: DebianVm) {
  const { DEBIAN_PROXY } = process.env;
  if (DEBIAN_PROXY) {
    await vm.on(
      `echo 'Acquire::http::Proxy "${DEBIAN_PROXY}";' > /etc/apt/apt.conf.d/99proxy`,
    );
  }
  await vm.on(
    `apt-get update -q && DEBIAN_FRONTEND=noninteractive apt-get install -yq --no-install-recommends docker.io docker-cli docker-compose docker-buildx nftables rsync chrony- >/dev/null
    for i in 1 2 3 4 5; do docker pull -q busybox:1.37.0 && break; sleep 5; done`,
    "",
    10 * minute,
  );
}
/** The names of all installed packages. */
const packages = (vm: DebianVm) =>
  vm.on(
    "dpkg-query -W -f '${db:Status-Abbrev}${Package}\\n' | sed -n 's/^ii *//p' | sort",
  );
const titles = ({ changes }: Look) => changes.map(({ title }) => title);
const applied = async (vm: DebianVm, toml: string, env = {}) => {
  const result = await vm.child<Applied>("apply", {
    toml,
    env: { ...secrets, ...env },
    ms: 25 * minute,
  });
  expect(result.failed).toEqual([]);
  return result.done;
};
const look = (vm: DebianVm, toml: string) =>
  vm.child<Look>("look", { toml, env: secrets });
/** A program that stands for an app with data on a pool. It writes the time into a file each second. */
const app = (name: string, folder: string) =>
  `docker run -d --name ${name} --restart unless-stopped -v ${folder}:/data busybox:1.37.0 sh -c 'trap exit TERM; while :; do date +%s >> /data/log; sleep 1 & wait $!; done'`;

/** Pools as TrueNAS makes them: they belong at /NAME, and somebody else puts /mnt in front of that. */
const makePools = `set -e
  options="-f -o ashift=12 -o compatibility=openzfs-2.3-linux -o cachefile=none -O compression=lz4 -O atime=off -R /mnt"
  zpool create $options fast /dev/disk/by-id/virtio-fast
  zpool create $options safe mirror /dev/disk/by-id/virtio-safe1 /dev/disk/by-id/virtio-safe2
  zfs create safe/projects; zfs create safe/app; zfs create fast/app
  key=/var/lib/snakeden/machine/keys/safe/private.key
  mkdir -p $(dirname $key); (umask 077; head -c 32 /dev/urandom | od -An -vtx1 | tr -d ' \\n' > $key)
  zfs create -o encryption=on -o keyformat=hex -o keylocation=file://$key safe/private
  zfs set keylocation=prompt safe/private
  chown 1000:100 /mnt/safe/projects; echo old > /mnt/safe/projects/letter.txt; chown 1000:100 /mnt/safe/projects/letter.txt
  zpool export fast; zpool export safe`;
/** Opens the pools with the commands that SnakeDen shows for that. */
async function openPools(vm: DebianVm, toml: string) {
  const { problems } = await look(vm, toml);
  const commands = problems.flatMap(({ topic, text }) =>
    topic === "pools"
      ? (/Run "(zpool import [^"]+)"/.exec(text)?.[1] ?? [])
      : [],
  );
  expect(commands.length).toBeGreaterThan(0);
  for (const command of commands) await vm.on(command);
}
/** Whether the program that stands for an app writes now. */
const writes = (file: string) =>
  `{ a=$(wc -l < ${file}) && sleep 3 && [ "$(wc -l < ${file})" -gt "$a" ]; } || exit 1`;

describe.skipIf(part !== "storage")("disks, shares, network and UPS", () => {
  const vm = new DebianVm({
    firstPort: 21_000,
    disks: { fast: 6, safe1: 6, safe2: 6, other: 1 },
    reach: { smb: [addresses.own, 445] },
  });
  beforeAll(async () => {
    await vm.create();
    await vm.powerOn();
    await Promise.all([installDocker(vm), vm.bringChild()]);
  }, 45 * minute);
  afterAll(() => vm.remove());

  /** A PC in the same network. */
  const pc = async (command: string, dialect = "SMB3_11") => {
    writeFileSync(
      vm.at("login"),
      "username = sam\npassword = a-test-password\n",
    );
    return await start([
      ...["smbclient", "-p", `${vm.port("smb")}`, "-A", vm.at("login")],
      ...[`--max-protocol=${dialect}`, "//127.0.0.1/Projects", "-c", command],
    ]);
  };
  const sharesWork = async (word: string) => {
    writeFileSync(vm.at("word.txt"), word);
    for (const dialect of ["SMB3_00", "SMB3_11"]) {
      const { code, out } = await pc(
        `put ${vm.at("word.txt")} from-pc.txt; get letter.txt ${vm.at("letter.txt")}`,
        dialect,
      );
      expect([code, out]).toEqual([0, expect.any(String)]);
    }
    expect(readFileSync(vm.at("letter.txt"), "utf8")).toBe("old\n");
    // Linux mounts the same folder, and what root writes there belongs to the user of machine.toml.
    expect(
      await vm.on(`set -e; mkdir -p /run/nfs
      timeout 60 mount -t nfs4 ${addresses.own}:/mnt/safe/projects /run/nfs
      trap "umount /run/nfs" EXIT
      cat /run/nfs/from-pc.txt; echo; echo linux > /run/nfs/from-linux.txt
      stat -c "%u:%g" /mnt/safe/projects/from-pc.txt /mnt/safe/projects/from-linux.txt`),
    ).toBe(`${word}\n1000:100\n1000:100`);
  };
  const appsWork = () =>
    vm.on(
      `set -e; ${writes("/mnt/fast/app/log")}; ${writes("/mnt/safe/app/log")}`,
    );

  test(
    "shows what it would change, and installs nothing for that",
    async () => {
      const before = await packages(vm);
      // Debian's installer puts the first account in a group of its own.
      const command = "usermod --gid users sam";
      expect((await look(vm, home())).problems).toEqual([
        {
          topic: "accounts",
          text: `The user sam was here before SnakeDen and is in other groups. Run "${command}" on the machine if that is right.`,
        },
      ]);
      await vm.on(command);
      const found = await look(vm, home());
      expect(found.problems).toEqual([]);
      expect(titles(found)).toEqual([
        "Turn on automatic security updates",
        "Close incoming ports",
        "Install ZFS",
        "Install Samba",
        "Install the NFS server",
        "Install NUT",
        "Change the network",
      ]);
      expect(await packages(vm)).toBe(before);
    },
    2 * minute,
  );

  test(
    "a network that nobody keeps goes back to the one of Debian's installer",
    async () => {
      const network = () =>
        vm.on(
          "ip -4 -brief address show scope global | grep -v docker; ip route show default; cat /etc/network/interfaces /etc/resolv.conf; test ! -e /sys/class/net/br0",
        );
      const before = await network();
      expect(before).toContain(addresses.first);
      await applied(vm, home(), { TRIAL_SECONDS: "45", DEN: router });
      expect(await vm.findAddress()).toBe("sshOwn");
      expect(await vm.on("ip -brief address show br0")).toContain(
        addresses.own,
      );
      await Bun.sleep(46_000);
      await vm.untilUp();
      // The program that has asked for the old address must go on after the undo.
      await Bun.sleep(5_000);
      expect(await vm.findAddress()).toBe("ssh");
      expect(await network()).toBe(before);
    },
    30 * minute,
  );

  test(
    "a network without a way to SnakeDen goes back immediately",
    async () => {
      const result = await vm.child<Applied>("apply", {
        toml: home(),
        env: { ...secrets, DEN: "10.0.2.99", PATIENCE_MS: "8000" },
      });
      expect(result.failed).toEqual([
        expect.objectContaining({
          title: "Change the network",
          problem: expect.stringContaining("The old settings are back."),
        }),
      ]);
      await Bun.sleep(3_000);
      expect(await vm.findAddress()).toBe("ssh");
      await vm.child("recover");
    },
    5 * minute,
  );

  test(
    "takes over pools, shares and the network",
    async () => {
      await vm.on(makePools);
      await openPools(vm, home());
      await applied(vm, home(), { DEN: router });
      expect(await vm.findAddress()).toBe("sshOwn");
      await vm.child("keep");
      await vm.on(
        `${app("fast", "/mnt/fast/app")}; ${app("safe", "/mnt/safe/app")}`,
      );
      // machine.toml doesn't have this one, so it belongs to somebody else.
      await vm.on(
        "zpool create -o cachefile=/etc/zfs/zpool.cache other /dev/disk/by-id/virtio-other; echo mine > /other/file",
      );
      expect(await look(vm, home())).toMatchObject({
        changes: [],
        problems: [],
      });
      await sharesWork("first");
      await appsWork();
      // TrueNAS has to be able to open them again.
      expect(
        await vm.on("zpool get -H -o value compatibility fast safe | sort -u"),
      ).toBe("openzfs-2.3-linux");
    },
    8 * minute,
  );

  test(
    "everything is back after a restart",
    async () => {
      await vm.restart();
      expect(await vm.findAddress()).toBe("sshOwn");
      expect(
        await vm.on(
          "zpool list -H -o name,health; journalctl -b -o cat | grep -i 'ordering cycle' || true",
        ),
      ).toBe("fast\tONLINE\nother\tONLINE\nsafe\tONLINE");
      expect(await vm.on("cat /other/file; zpool export other")).toBe("mine");
      await sharesWork("after a restart");
      await appsWork();
      expect(await look(vm, home())).toMatchObject({
        changes: [],
        problems: [],
      });
    },
    6 * minute,
  );

  test(
    "an app never starts on the empty folder of an encrypted dataset",
    async () => {
      const key = "/var/lib/snakeden/machine/keys/safe/private.key";
      const log = "/mnt/safe/private/log";
      await vm.on(app("private", "/mnt/safe/private"));
      const settled = () =>
        vm.attempt("timeout 90 systemctl is-system-running --wait");
      await vm.restart();
      await settled();
      await vm.on(writes(log));
      const lines = Number(await vm.on(`wc -l < ${log}`));

      await vm.on(`mv ${key} /root/private.key`);
      await vm.restart();
      await settled();
      expect(
        await vm.on(
          "ls -A /mnt/safe/private; ! touch /mnt/safe/private/x 2>/dev/null; zfs get -H -o value mounted safe/private",
        ),
      ).toBe("no");
      await appsWork();

      // The agent opens it as soon as the key is there. Whatever began without it has to begin again.
      await vm.on(`mv /root/private.key ${key}`);
      expect(await vm.child<Applied>("care")).toMatchObject({
        done: ["Unlock the folder safe/private"],
        failed: [],
      });
      await vm.on(`docker restart private >/dev/null; ${writes(log)}`);
      expect(Number(await vm.on(`wc -l < ${log}`))).toBeGreaterThan(lines);
      await vm.on("docker rm -f private");
    },
    8 * minute,
  );

  test(
    "without the disks of a pool, nothing writes into its folder, and the rest works",
    async () => {
      const lines = Number(await vm.on("wc -l < /mnt/safe/app/log"));
      await vm.powerOff();
      await vm.powerOn({ without: ["safe1", "safe2"] });
      await vm.attempt("timeout 90 systemctl is-system-running --wait");
      await vm.on(writes("/mnt/fast/app/log"));
      expect(
        await vm.on(
          "docker ps --format '{{.Names}}'; ls -A /mnt/safe; ! touch /mnt/safe/x 2>/dev/null; ! docker start safe 2>/dev/null; ls -A /mnt/safe",
        ),
      ).toBe("fast");
      expect((await pc("put /etc/hostname x")).code).not.toBe(0);
      // Linux still lists the folder, and gives it to nobody.
      expect(
        await vm.on(`mkdir -p /run/nfs
          ! timeout 60 mount -t nfs4 ${addresses.own}:/mnt/safe/projects /run/nfs 2>/dev/null; ls -A /run/nfs /mnt/safe`),
      ).toBe("/mnt/safe:\n\n/run/nfs:");
      const { changes, problems } = await look(vm, home());
      expect(problems.map(({ text }) => text).join("\n")).toContain(
        "The pool safe isn't open.",
      );
      // Nobody offers to make the folders of that pool anew.
      expect(changes.filter(({ topic }) => topic === "folders")).toEqual([]);

      await vm.powerOff();
      await vm.powerOn();
      await vm.attempt("timeout 90 systemctl is-system-running --wait");
      await sharesWork("with its disks again");
      await appsWork();
      expect(Number(await vm.on("wc -l < /mnt/safe/app/log"))).toBeGreaterThan(
        lines,
      );
      expect(await look(vm, home())).toMatchObject({
        changes: [],
        problems: [],
      });
    },
    12 * minute,
  );

  test(
    "a low battery shuts the machine down with closed pools",
    async () => {
      // A UPS that reads what it says from a file, in the place of the driver for the real ones.
      await vm.on(`cat > /etc/systemd/system/pretend-ups.service <<END
[Unit]
Before=nut-driver.target nut-driver-enumerator.service nut-driver@ups.service
[Service]
Type=oneshot
RemainAfterExit=yes
# The machine only starts when there is power again.
ExecStartPre=-/usr/bin/sed -i "s/ups.status: .*/ups.status: OL/" /etc/nut/auto
ExecStart=/usr/bin/mount --bind /lib/nut/dummy-ups /lib/nut/usbhid-ups
[Install]
WantedBy=multi-user.target
END
      printf "device.mfr: Test\\nups.status: OL\\nbattery.charge: 100\\nTIMER 5\\n" > /etc/nut/auto
      chgrp nut /etc/nut/auto; chmod 640 /etc/nut/auto
      systemctl daemon-reload; systemctl enable -q --now pretend-ups.service; systemctl restart nut-driver@ups.service
      for i in $(seq 30); do upsc ups@localhost ups.status 2>/dev/null | grep -qx OL && exit; sleep 1; done; exit 1`);
      expect(await vm.child("state")).toMatchObject({
        ups: { power: "outlet", charge: 100 },
      });
      await vm.on("sed -i 's/ups.status: OL/ups.status: OB LB/' /etc/nut/auto");
      await vm.untilOff(3 * minute);
      await vm.powerOn();
      const said = await vm.on("journalctl -b -1 -o cat");
      expect(said).toMatch(/battery is low|low battery/i);
      expect(said).toMatch(/Reached target .*(Power Off|poweroff)/i);
      await vm.attempt("timeout 90 systemctl is-system-running --wait");
      await appsWork();
      expect(await vm.on("zpool status -x")).toBe("all pools are healthy");
    },
    10 * minute,
  );
});

/** A package that comes from a folder on the machine, because the ones of Debian work. */
const publish = (
  name: string,
  version: string,
  files: string,
  script = "",
  more = "",
) => `set -e
  d=/var/lib/snakeden/repo; mkdir -p $d; cd $d; rm -rf p; mkdir -p p/DEBIAN; (cd p; ${files})
  printf 'Package: ${name}\\nVersion: ${version}\\nArchitecture: all\\nMaintainer: Test <test@example.org>\\nDescription: Test\\n${more}' > p/DEBIAN/control
  printf '#!/bin/sh\\n%s\\n' '${script}' > p/DEBIAN/postinst; chmod 755 p/DEBIAN/postinst
  dpkg-deb --build -Znone p ${name}_${version}.deb >/dev/null; rm -r p
  : > Packages; for one in *.deb; do dpkg-deb --field $one >> Packages
    printf 'Filename: ./%s\\nSize: %s\\nSHA256: %s\\n\\n' $one $(stat -c %s $one) $(sha256sum $one | cut -d' ' -f1) >> Packages; done
  echo "deb [trusted=yes] file:$d ./" > /etc/apt/sources.list.d/test.list
  apt-get update -q >/dev/null`;

describe.skipIf(part !== "system")("updates that go wrong", () => {
  const vm = new DebianVm({ firstPort: 21_100, disks: { fast: 6 } });
  const toml = `pools = ["fast"]
[updates]
automatic = "off"
snapshots = 3
`;
  beforeAll(async () => {
    await vm.create();
    await vm.powerOn();
    await Promise.all([installDocker(vm), vm.bringChild()]);
    await vm.on(
      `mkdir -p /var/lib/snakeden/apps/notes; ${app("notes", "/var/lib/snakeden/apps/notes")}`,
    );
  }, 45 * minute);
  afterAll(() => vm.remove());

  const older = () => vm.on("/usr/local/lib/snakeden/system list");
  const newest = async () =>
    (await older()).split("\n").at(-1)!.split("\t")[0]!;
  /** What an app and a person write after the update. */
  const writeAfter = (word: string) =>
    vm.on(
      `echo ${word} >> /var/lib/snakeden/apps/notes/after; echo ${word} >> /home/after; echo ${word} > /etc/after; sync`,
    );
  /** The system is the one from before, and nothing of the data is lost. */
  const isBack = async (word: string, wrote: number) => {
    const data = await vm.on(
      "cat /var/lib/snakeden/apps/notes/after /home/after; ls /etc/after 2>/dev/null; true",
    );
    expect(data.split("\n").filter((line) => line === word)).toHaveLength(2);
    expect(data).not.toContain("/etc/after");
    await vm.on(writes("/var/lib/snakeden/apps/notes/log"));
    expect(
      Number(await vm.on("wc -l < /var/lib/snakeden/apps/notes/log")),
    ).toBeGreaterThan(wrote);
    expect(
      await vm.on("dpkg --audit; findmnt --noheadings --output FSROOT /"),
    ).toBe("/@rootfs");
    expect(await vm.on("systemctl is-system-running")).toBe("running");
  };
  const wrote = async () =>
    Number(await vm.on("wc -l < /var/lib/snakeden/apps/notes/log"));

  test(
    "leaves data where it is when it can't move completely",
    async () => {
      const title = "Keep the system before updates";
      const notes = "/var/lib/snakeden/apps/notes/log";
      const problemsOf = async () => {
        const { changes, problems } = await look(vm, toml);
        expect(changes.map((one) => one.title)).not.toContain(title);
        return problems.map(({ text }) => text).join("\n");
      };
      // SnakeDen makes each app a subvolume on a machine that was there before this.
      await vm.on(
        "btrfs -q subvolume create /var/lib/snakeden/apps/wiki; echo page > /var/lib/snakeden/apps/wiki/page",
      );
      expect(await problemsOf()).toContain(
        "/var/lib/snakeden/apps/wiki is a Btrfs subvolume",
      );
      await vm.on(
        "btrfs -q subvolume delete /var/lib/snakeden/apps/wiki; mkdir -p /srv/media /opt/media; mount --bind /opt/media /srv/media",
      );
      expect(await problemsOf()).toContain(
        "Something is mounted at /srv/media",
      );
      await vm.on("umount /srv/media");

      const refused = async (why: string) => {
        const { failed } = await vm.child<Applied>("apply", {
          toml,
          env: secrets,
          ms: 25 * minute,
        });
        expect(failed.map((one) => one.title)).toEqual([title]);
        expect(
          await vm.on("journalctl -u snakeden-prepare -o cat | tail -20"),
        ).toContain(why);
        // Everything goes on as before, as soon as Docker has started it again.
        await vm.on(
          `for i in 1 2 3 4 5; do if ( ${writes(notes)} ); then exit; fi; done; docker ps -a; docker logs --tail 5 notes; exit 1`,
        );
        expect(await vm.on("findmnt /home /srv /var/lib/docker; true")).toBe(
          "",
        );
      };
      await vm.on(
        "systemd-run -q --unit=writer sh -c 'exec 3>>/srv/log; while :; do date >&3; sleep 1; done'",
      );
      await refused("The program sh is writing into /srv.");
      expect(
        await vm.on(
          "for i in 1 2 3 4; do /usr/local/lib/snakeden/system prepare >/dev/null 2>&1 && echo moved; done; systemctl is-active docker",
        ),
      ).toBe("active");
      await vm.on(
        `systemctl stop writer; echo '{"live-restore": true}' > /etc/docker/daemon.json; systemctl reload docker; sleep 2`,
      );
      await refused("Containers go on without Docker here");
      // Docker keeps containers off for good when it finds this setting gone after a restart.
      await vm.on(
        `echo '{"live-restore": false}' > /etc/docker/daemon.json; systemctl reload docker; sleep 2; rm /etc/docker/daemon.json`,
      );
      await vm.on(writes(notes));

      // Another Linux on this disk.
      await vm.on(`mkdir -p /run/disk; mount -o subvolid=5 $(findmnt -no SOURCE / | sed 's/\\[.*//') /run/disk
        btrfs -q subvolume create /run/disk/@home; echo precious > /run/disk/@home/letter; umount /run/disk`);
    },
    25 * minute,
  );

  test(
    "puts the data of apps apart from the system, without losing any",
    async () => {
      // Like Tailscale, this needs some seconds after each start. Joining the den comes next, and the den can
      // be an address that only Tailscale reaches.
      await vm.on(`cat > /usr/local/bin/tailscale <<'SH'
#!/bin/sh
state=Starting
[ $(($(date +%s) - $(stat -c %Y /run/pretend-tailscale))) -lt 4 ] || state=Running
echo "$state" >> /var/tmp/tailscale-asked
printf '{\\n  "BackendState": "%s"\\n}\\n' "$state"
SH
        chmod +x /usr/local/bin/tailscale
        printf '[Service]\\nType=oneshot\\nRemainAfterExit=yes\\nExecStart=touch /run/pretend-tailscale\\n' > /etc/systemd/system/tailscaled.service
        systemctl daemon-reload; systemctl start tailscaled; sleep 5`);
      await applied(vm, toml);
      const asked = await vm.on(
        `cat /var/tmp/tailscale-asked; systemctl stop tailscaled; rm /usr/local/bin/tailscale /etc/systemd/system/tailscaled.service /var/tmp/tailscale-asked; systemctl daemon-reload`,
      );
      expect([...new Set(asked.split("\n").slice(1))]).toEqual([
        "Starting",
        "Running",
      ]);
      expect(
        await vm.on(
          "findmnt --noheadings --output FSROOT /var/lib/snakeden /var/lib/docker /home | sort",
        ),
      ).not.toContain("@rootfs");
      expect(
        await vm.on(`mount -o subvolid=5 $(findmnt -no SOURCE / | sed 's/\\[.*//') /run/disk
          cat /run/disk/@home-*/letter; ls /run/disk/@home | grep letter; umount /run/disk`),
      ).toBe("precious");
      await vm.on(`${writes("/var/lib/snakeden/apps/notes/log")}
        zpool create -o cachefile=/etc/zfs/zpool.cache -O mountpoint=/fast -R /mnt fast /dev/disk/by-id/virtio-fast`);
      expect(await look(vm, toml)).toMatchObject({ changes: [], problems: [] });
      expect(await older()).toBe("");
    },
    30 * minute,
  );

  test(
    "a failed update is undone by going back to the system before it",
    async () => {
      await vm.on(`${publish("greeting", "1", "mkdir -p usr/share/greeting; echo hello > usr/share/greeting/text")}
        apt-get install -yq greeting >/dev/null`);
      // A new package is no update, and nobody needs a system from before it.
      expect(await older()).toBe("");
      await vm.on(
        publish(
          "greeting",
          "2",
          "mkdir -p usr/share/greeting; echo broken > usr/share/greeting/text",
          "rm -f /usr/bin/less; exit 1",
        ),
      );
      const result = await vm.child<{ error?: string }>("upgrade");
      expect(result.error).toBeTruthy();
      expect(await vm.on("dpkg --audit")).toContain("greeting");
      // What is in a subvolume of its own isn't in the older system, and still has to be there.
      await vm.on(
        "btrfs -q subvolume create /data; echo rows > /data/rows; sync",
      );
      const before = await wrote();
      await writeAfter("first");
      const id = await newest();
      expect(await vm.child("systems")).toMatchObject({ id });
      await vm.child(`go-back ${id}`);
      expect(await vm.child("restart-needed")).not.toEqual({});
      await vm.restart();
      await isBack("first", before);
      expect(
        await vm.on("cat /usr/share/greeting/text; ls /usr/bin/less"),
      ).toBe("hello\n/usr/bin/less");
      expect(await vm.on("cat /data/rows")).toBe("rows");
      // The system that was left is the newest one, so it isn't the first that is deleted.
      expect((await older()).split("\n").at(-1)).toContain("left on purpose");
      expect(await newest()).not.toBe(id);
      expect(await vm.on("zpool list -H -o name,health")).toBe("fast\tONLINE");
    },
    10 * minute,
  );

  test(
    "a machine that doesn't start any more comes back with an older system from the menu",
    async () => {
      await vm.on(
        publish(
          "greeting",
          "3",
          "mkdir -p usr/share/greeting; echo three > usr/share/greeting/text",
          "rm -f /usr/lib/systemd/systemd /sbin/init",
        ),
      );
      await vm.child("upgrade");
      const before = await wrote();
      await writeAfter("second");
      let from = vm.serial().length;
      await vm.monitor("system_reset");
      await vm.untilSaid(
        /have requested \/sbin\/init|No init found|Kernel panic|\(initramfs\)/,
        from,
        2 * minute,
      );

      // What a person does at the screen: the last line of the menu, and there the first system.
      from = vm.serial().length;
      await vm.restart(async () => {
        await vm.monitor("system_reset");
        await vm.untilSaid(/Older systems/, from);
        await vm.press("end", "ret");
        await vm.untilSaid(/before an update/, from);
        await vm.press("ret");
      });
      await isBack("second", before);
      expect(await vm.on("cat /usr/share/greeting/text")).toBe("hello");
      // Debian takes the bad version back. The next update would install it again otherwise.
      await vm.on("rm /var/lib/snakeden/repo/*.deb");
      // From now on, it starts without anybody at the screen.
      await vm.restart();
      await isBack("second", before);
    },
    12 * minute,
  );

  test(
    "a kernel without ZFS never starts, and the last one that worked does",
    async () => {
      const running = await vm.on("uname -r");
      const bad = "6.99.0+deb13-amd64";
      await vm.on(
        publish(
          "linux-image-amd64",
          "6.99.0-1",
          `mkdir -p boot lib/modules; cp /boot/vmlinuz-${running} boot/vmlinuz-${bad}; cp /boot/config-${running} boot/config-${bad}; cp -r /lib/modules/${running}/kernel lib/modules/tmp; mkdir -p lib/modules/${bad}; mv lib/modules/tmp lib/modules/${bad}/kernel; cp /lib/modules/${running}/modules.order /lib/modules/${running}/modules.builtin* lib/modules/${bad}/`,
          `depmod ${bad}; DEB_MAINT_PARAMS=configure run-parts --arg=${bad} --arg=/boot/vmlinuz-${bad} /etc/kernel/postinst.d`,
        ),
      );
      const result = await vm.child<{ error?: string }>("upgrade");
      expect(result.error).toBeUndefined();
      const updates = await vm.child<{ problem?: string }>("updates");
      expect(updates.problem).toBe(
        `ZFS couldn't be built for the new kernel ${bad}. The machine starts ${running} until that works.`,
      );
      // Nobody is asked to restart for a kernel that wouldn't be used.
      expect(await vm.child("restart-needed")).toEqual({});
      await vm.restart();
      expect(
        await vm.on(
          "uname -r; zpool list -H -o name,health; systemctl is-system-running",
        ),
      ).toBe(`${running}\nfast\tONLINE\nrunning`);
    },
    15 * minute,
  );

  test(
    "keeps as many older systems as machine.toml says",
    async () => {
      for (const version of [101, 102, 103]) {
        await vm.on(`${publish("greeting", `${version}`, `mkdir -p usr/share/greeting; echo ${version} > usr/share/greeting/text`)}
          apt-get install -yq --only-upgrade greeting >/dev/null`);
      }
      expect((await older()).split("\n")).toHaveLength(3);
    },
    5 * minute,
  );
});

describe.skipIf(part !== "vm")("a VM from the disk of TrueNAS", () => {
  const guest = "10.0.2.60";
  const vm = new DebianVm({
    firstPort: 21_200,
    memory: 4096,
    disks: { fast: 12, safe1: 8, safe2: 8 },
    reach: { guest: [guest, 22] },
  });
  const mac = "52:54:00:aa:00:60";
  const toml = home(`[[vm]]
name = "dev"
cpus = 2
memory = "1GiB"
disk = "fast/vms/dev"
from = "fast/dev-abc123@move"
mac = "${mac}"
autostart = true
[[backup.vm]]
name = "dev"
to = "safe/vms"
schedule = "30 3 * * *"
keep = 7
`);
  beforeAll(async () => {
    await vm.create();
    await vm.powerOn();
    await Promise.all([installDocker(vm), vm.bringChild()]);
    await vm.on("usermod --gid users sam");
  }, 45 * minute);
  afterAll(() => vm.remove());

  const inGuest = async (script: string) => {
    const { code, out } = await start([
      ...["ssh", "-q", "-F", "none", "-p", `${vm.port("guest")}`],
      ...["-o", "StrictHostKeyChecking=no", "-o", "ConnectTimeout=5"],
      ...["-o", "UserKnownHostsFile=/dev/null", "-i", vm.at("key")],
      ...["root@127.0.0.1", script],
    ]);
    return code === 0 ? out : undefined;
  };
  const untilGuest = async (ms = 12 * minute) => {
    for (const end = performance.now() + ms; ; await Bun.sleep(2_000)) {
      if ((await inGuest("true")) !== undefined) return;
      if (performance.now() > end) {
        throw new Error(
          `The VM doesn't answer.\n${await vm.on("incus list; incus info dev --show-log | tail -30; incus console dev --show-log | tail -c 2000; top -b -n 1 | head -12; bridge link; nft list ruleset | grep -A9 DOCKER-USER")}`,
        );
      }
    }
  };
  /** All of the disk that TrueNAS starts again on the way back. */
  const original = () =>
    vm.on("sha256sum < /dev/zvol/fast/dev-abc123", "", 5 * minute);
  let atFirst: string;

  test(
    "starts it from a clone, with its address in the network of the machine",
    async () => {
      await applied(vm, home(), { DEN: router });
      await vm.child("keep");
      await vm.on(
        `${makePools}; apt-get install -yq --no-install-recommends curl ca-certificates qemu-utils >/dev/null`,
      );
      await openPools(vm, home());
      const { DEBIAN_VM_IMAGE } = process.env;
      const source =
        "https://cloud.debian.org/images/cloud/trixie/latest/debian-13-genericcloud-amd64.qcow2";
      await vm.on(
        DEBIAN_VM_IMAGE
          ? "cat > /mnt/fast/guest.qcow2"
          : `curl -fsSL --retry 5 -o /mnt/fast/guest.qcow2 ${source}`,
        DEBIAN_VM_IMAGE ? readFileSync(DEBIAN_VM_IMAGE) : "",
      );
      await vm.on(
        `set -e; zfs create -s -V 5G -o volmode=full fast/dev-abc123; udevadm settle
        qemu-img convert -n -O raw /mnt/fast/guest.qcow2 /dev/zvol/fast/dev-abc123; rm /mnt/fast/guest.qcow2
        # Whatever udev still reads makes the disk busy for a moment.
        for i in $(seq 30); do udevadm settle; [ ! -e /dev/zvol/fast/dev-abc123-part1 ] || break; blockdev --rereadpt /dev/zvol/fast/dev-abc123 || sleep 1; done
        mkdir -p /run/guest; mount /dev/zvol/fast/dev-abc123-part1 /run/guest
        seed=/run/guest/var/lib/cloud/seed/nocloud; mkdir -p $seed; echo "instance-id: dev" > $seed/meta-data
        printf '#cloud-config\\ndisable_root: false\\nssh_authorized_keys: ["%s"]\\n' "$(head -1 /root/.ssh/authorized_keys)" > $seed/user-data
        cat > $seed/network-config <<END
version: 2
ethernets:
  lan:
    match: { macaddress: "${mac}" }
    addresses: [ ${guest}/24 ]
    routes: [ { to: default, via: ${router} } ]
END
        # Three machines deep, each letter on a console stops all of them for a moment.
        sed -i -E "/vmlinuz/ s/ (console=ttyS0|earlyprintk=)[^ ]*//g; /vmlinuz/ s/$/ quiet/" /run/guest/boot/grub/grub.cfg
        echo "from TrueNAS" > /run/guest/root/file
        umount /run/guest; zfs snapshot fast/dev-abc123@move`,
        "",
        5 * minute,
      );
      atFirst = await original();
      const done = await applied(vm, toml, { DEN: router });
      // The shares have waited for the pools.
      expect(done).toEqual([
        ...["Install Incus", "Unlock the folder safe/private"],
        "Change the shares for computers",
        ...["Change the folders for NFS", "Add the VM dev"],
      ]);
      await untilGuest();
      expect(await inGuest("cat /root/file; echo new > /root/file; sync")).toBe(
        "from TrueNAS",
      );
      expect(await vm.on("zfs get -H -o value origin fast/vms/dev")).toBe(
        "fast/dev-abc123@move",
      );
      expect(await original()).toBe(atFirst);
      expect(await look(vm, toml)).toMatchObject({ changes: [], problems: [] });
    },
    45 * minute,
  );

  test(
    "it comes back after a restart, and its network passes the firewall and Docker",
    async () => {
      await vm.restart();
      await untilGuest();
      // The VM can have a folder of this machine open, so NFS ends after it.
      const ends = await vm.on(
        "journalctl -b -1 -o cat -u incus-startup.service -u nfs-server.service | grep '^Stopp'",
      );
      expect(ends).toMatch(/^Stopped incus-startup.*\nStopping nfs-server/m);
      expect(
        await inGuest(
          `cat /root/file; ping -c 1 -W 3 ${addresses.own} >/dev/null && echo machine; ping -c 1 -W 3 ${router} >/dev/null && echo router`,
        ),
      ).toBe("new\nmachine\nrouter");
      expect(await original()).toBe(atFirst);
    },
    15 * minute,
  );

  test(
    "its disk is copied to the other pool, and an earlier one comes back",
    async () => {
      const backup = {
        name: "dev",
        disk: "fast/vms/dev",
        to: "safe/vms",
        keep: 7,
      };
      const point = await vm.child<{ name: string; guid: string }>(
        `copy-vm '${JSON.stringify(backup)}'`,
      );
      expect(point).toMatchObject({ name: expect.any(String) });
      await inGuest("echo newest > /root/file; sync");
      await vm.child(
        `restore-vm '${JSON.stringify({ backup, restored: { disk: "fast/vms/again", snapshot: point.name, guid: point.guid } })}'`,
      );
      expect(
        await vm.on(
          "mkdir -p /run/guest; zfs clone -o volmode=full $(zfs list -H -t snapshot -o name -r fast/vms/again | tail -1) fast/vms/look; udevadm settle; mount -o ro,noload /dev/zvol/fast/vms/look-part1 /run/guest; cat /run/guest/root/file; umount /run/guest; zfs destroy fast/vms/look",
        ),
      ).toBe("new");
      expect(await inGuest("cat /root/file")).toBe("newest");
    },
    15 * minute,
  );
});

describe.skipIf(part !== "secure-boot")("ZFS with Secure Boot", () => {
  const vm = new DebianVm({
    firstPort: 21_300,
    disks: { fast: 6 },
    hasSecureBoot: true,
  });
  const toml = 'pools = ["fast"]\n';
  beforeAll(async () => {
    await vm.create();
    await vm.powerOn();
    await Promise.all([installDocker(vm), vm.bringChild()]);
  }, 45 * minute);
  afterAll(() => vm.remove());

  test(
    "says how to register the key of the machine, and ZFS works after that",
    async () => {
      expect(await vm.on("mokutil --sb-state")).toBe("SecureBoot enabled");
      const { failed } = await vm.child<Applied>("apply", {
        toml,
        ms: 25 * minute,
      });
      const [{ problem = "" } = {}] = failed;
      expect(problem).toContain("Secure Boot doesn't know the key");
      const command = /Run "sudo (mokutil [^"]+)"/.exec(problem)![1]!;
      await vm.on(`printf 'apassword\\napassword\\n' | ${command}`);

      await vm.restart(async () => {
        const start = vm.serial().length;
        await vm.attempt("systemctl reboot");
        await vm.untilSaid(/Press any key to perform MOK/, start, 2 * minute);
        await vm.press("ret");
        // Each menu begins with its first line, which is not the one that is wanted.
        for (const choice of ["Enroll MOK", "Continue", "Yes"]) {
          await vm.untilSaid(new RegExp(`${choice}\\s`), start);
          await Bun.sleep(1_000);
          await vm.press("down", "ret");
        }
        await vm.untilSaid(/Password:/, start);
        await vm.press(..."apassword", "ret");
        await vm.untilSaid(/Reboot/, start);
        await Bun.sleep(1_000);
        await vm.press("ret");
      });

      expect(await vm.on("mokutil --sb-state")).toBe("SecureBoot enabled");
      await vm.on(
        "zpool create -o cachefile=/etc/zfs/zpool.cache -O mountpoint=/fast -R /mnt fast /dev/disk/by-id/virtio-fast",
      );
      expect(await look(vm, toml)).toMatchObject({ changes: [], problems: [] });
    },
    45 * minute,
  );
});
