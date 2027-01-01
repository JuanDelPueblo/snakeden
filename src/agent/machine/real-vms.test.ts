// These tests make a real VM with ZFS, Incus and KVM, from an image that they download. They need root and
// a machine that nobody minds: VM_TEST=1. On Ubuntu, the packages are zfsutils-linux, incus,
// qemu-system-x86, ovmf, qemu-utils and dnsmasq-base.
// The test uses pools "sdvmpool" and "sdvmcopies" and the bridge "sdvmbr0".
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changeVmDisk } from "../../config/vm-recovery.ts";
import { VmCopies } from "../backups/vm-copies.ts";
import { type Run, run } from "../run.ts";
import { UsageReader } from "../usage.ts";
import { VmConsoles } from "../vm-console.ts";
import type { DebianChanger } from "./debian-types.ts";
import { createMachineSettings } from "./settings.ts";

const pool = "sdvmpool";
const bridge = "sdvmbr0";
const minute = 60_000;
/** Where the packages of Ubuntu have it. */
const incus = "/var/lib/incus/unix.socket";

describe.skipIf(!process.env.VM_TEST)("a real VM", () => {
  let folder: string;
  let toml: string;
  let network: Bun.Subprocess;
  let key: string;

  async function sh(script: string) {
    const { code, out, error } = await run(["sh", "-euc", script], {
      timeoutMs: 5 * minute,
    });
    if (code !== 0) throw new Error(`${script}\n${out}\n${error}`);
    return out.trim();
  }
  /** The network of the computer that runs this isn't set up by NetworkManager. */
  const ownRun: Run = async (command, options) =>
    command[0] === "nmcli"
      ? { code: 1, out: "", error: "NetworkManager is not running." }
      : await run(command, options);
  const steps: string[] = [];
  const step = (title: string) => void steps.push(title);
  const settings = () =>
    createMachineSettings({
      readConfig: async () => ({ toml, secrets: {} }),
      reachDen: async () => true,
      run: ownRun,
      paths: { incus, data: join(folder, "data"), etc: join(folder, "etc") },
      // Only the VMs count here, so nothing of the system of this computer is looked at.
      debian: {
        root: folder,
        changer: { trial: () => undefined } as unknown as DebianChanger,
        parts: async () => ({ found: new Map(), waiting: new Set() }),
      },
    });
  async function apply(title: string) {
    const one = settings();
    const { failed, done } = await one.apply((await one.look()).id, step);
    // Everything about the network fails here, and nothing needs it.
    expect(failed.filter(({ topic }) => topic === "vms")).toEqual([]);
    expect(done).toContain(title);
  }
  const vm = async () => (await settings().state()).vms[0]!;
  async function until<T>(
    what: string,
    look: () => Promise<T | undefined | false>,
    ms = 5 * minute,
  ): Promise<T> {
    const end = performance.now() + ms;
    for (;;) {
      const found = await look().catch(() => undefined);
      if (found) return found;
      if (performance.now() > end) throw new Error(`Waited for ${what}`);
      await Bun.sleep(1000);
    }
  }
  const inGuest = async (address: string, command: string) =>
    await sh(
      `ssh -i ${folder}/key -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=5 -o LogLevel=ERROR sam@${address} '${command}'`,
    );
  const reached = (address: string) =>
    until("SSH", async () => (await inGuest(address, "echo yes")) === "yes");

  /** The others are the small ones of Incus and cloud-init. */
  const largestDisk = async (address: string) =>
    Number(await inGuest(address, "lsblk -bdno SIZE | sort -n | tail -1"));

  beforeAll(async () => {
    folder = mkdtempSync(join(tmpdir(), "real-vms-"));
    await sh(`mkdir -p ${folder}/etc ${folder}/data
      ssh-keygen -q -t ed25519 -N "" -f ${folder}/key
      truncate -s 24G ${folder}/disk
      zpool create -m /mnt/${pool} ${pool} ${folder}/disk
      ip link add ${bridge} type bridge; ip address add 192.0.2.1/24 dev ${bridge}; ip link set ${bridge} up
      iptables -I FORWARD -i ${bridge} -j ACCEPT; iptables -I FORWARD -o ${bridge} -j ACCEPT
      iptables -t nat -A POSTROUTING -s 192.0.2.0/24 ! -d 192.0.2.0/24 -j MASQUERADE
      sysctl -qw net.ipv4.ip_forward=1`);
    network = Bun.spawn(
      [
        ...["dnsmasq", "--keep-in-foreground", "--conf-file=/dev/null"],
        ...[`--interface=${bridge}`, "--bind-interfaces", "--port=0"],
        ...["--dhcp-range=192.0.2.100,192.0.2.150,1h"],
        ...["--dhcp-option=6,1.1.1.1", `--dhcp-leasefile=${folder}/leases`],
      ],
      { stdio: ["ignore", "ignore", "inherit"] },
    );
    key = readFileSync(join(folder, "key.pub"), "utf8").trim();
    toml = `pools = ["${pool}"]

[network]
address = "192.0.2.1/24"
gateway = "192.0.2.254"
dns = []
bridge = "${bridge}"

[[vm]]
name = "web"
cpus = 2
memory = "1GiB"
disk = "${pool}/vms/web"
size = "8GiB"
image = "debian-13"
login = "sam"
ssh_keys = ["${key}"]
mac = "02:00:00:5d:0e:01"
`;
  }, 5 * minute);
  afterAll(async () => {
    network?.kill();
    await sh(`incus delete --force web other || true
      zpool destroy -f ${pool} || true
      ip link delete ${bridge} || true`);
    rmSync(folder, { recursive: true, force: true });
  }, 5 * minute);

  test(
    "is made from the image, and says where it is",
    async () => {
      // A dataset with this name, as "zfs create -p" makes it, would lie on top of it.
      await sh(`mkdir /mnt/${pool}/vms; echo mine > /mnt/${pool}/vms/old.raw`);
      await apply("Add the VM web");
      expect(await sh(`cat /mnt/${pool}/vms/old.raw`)).toBe("mine");
      expect(await sh(`zfs get -Ho value mounted ${pool}/vms`)).toBe("no");
      expect(steps).toContain("Writing Debian 13 to it");
      const address = await until("its address", async () => {
        const { address } = await vm();
        return address;
      });
      await reached(address);
      expect(await inGuest(address, "hostname; sudo whoami")).toBe("web\nroot");
      // The image has no program that tells Incus more, so this is what the machine sees by itself.
      const { network } = await vm();
      console.log(JSON.stringify(network));
      const [card] = network!.cards;
      expect(network!.cards).toHaveLength(1);
      expect(card).toMatchObject({
        ...{ mac: "02:00:00:5d:0e:01", network: bridge },
        ...{ isHome: true, isUp: true },
      });
      expect(card!.addresses[0]).toBe(address);
      expect(network!.hasTools).toBe(false);
      const guest = "cat /sys/class/net/e*/address; hostname -I";
      const [mac, addresses = ""] = (await inGuest(address, guest)).split("\n");
      expect(card!.mac).toBe(mac!);
      expect(addresses.split(" ")).toContain(address);
      expect(await largestDisk(address)).toBe(8 * 2 ** 30);
      expect((await settings().look()).problems).toEqual(
        expect.not.arrayContaining([expect.objectContaining({ topic: "vms" })]),
      );
    },
    10 * minute,
  );

  test(
    "shows how busy it is",
    async () => {
      const { address } = await vm();
      await inGuest(
        address!,
        "head -c 300000000 /dev/zero > /dev/shm/x; nohup timeout 60 yes > /dev/null 2>&1 & exit",
      );
      const reader = new UsageReader({
        docker: { listRunning: async () => [], pidOf: async () => undefined },
        ...{ apps: () => [], vms: () => ["web"], incusSocket: incus },
        firstLookMs: 10_000,
      });
      const { machine, vms = [] } = await reader.read();
      console.log(JSON.stringify({ machine, vms }));
      expect(vms).toHaveLength(1);
      const { cores, memoryBytes } = vms[0]!;
      expect(cores).toBeGreaterThan(0.7);
      expect(cores).toBeLessThan(1.5);
      // Its GB, and a little for the program that plays the computer.
      expect(memoryBytes).toBeGreaterThan(300e6);
      expect(memoryBytes).toBeLessThan(1.3 * 2 ** 30);
      // Ten megabytes in one direction, which the other one only confirms.
      const moved = () => reader.read().then(({ vms: [one] = [] }) => one!);
      const before = (await moved()).cards![0]!;
      expect(before.mac).toBe("02:00:00:5d:0e:01");
      await inGuest(address!, "head -c 10000000 /dev/zero");
      const after = (await moved()).cards![0]!;
      expect(after.sent - before.sent).toBeWithin(10e6, 13e6);
      expect(after.received - before.received).toBeWithin(1, 3e6);
      expect(machine!.cores).toBeGreaterThanOrEqual(cores!);
      await inGuest(address!, "rm /dev/shm/x");
    },
    2 * minute,
  );

  test(
    "has a text console",
    async () => {
      let heard = "";
      const ends = new Map<string, string>();
      const consoles = new VmConsoles({
        socket: incus,
        open: (name, size) => settings().openConsole(name, size),
        send(message) {
          if (message.type === "console") {
            heard += Buffer.from(message.data, "base64").toString();
          }
          if (message.type === "console-end") {
            ends.set(message.id, message.problem ?? "over");
          }
        },
        waitingBytes: () => 0,
      });
      const type = (text: string, id = "a") =>
        consoles.input(id, Buffer.from(text).toString("base64"));
      await consoles.start("a", "web", { columns: 80, rows: 24 });
      await until("the prompt", async () => {
        type("\r");
        return heard.includes("web login:");
      });
      consoles.resize("a", { columns: 100, rows: 30 });
      type("sam\r");
      await until("the question", async () => /password/i.test(heard));
      expect(ends.size).toBe(0);
      // Incus refuses a second one, unless it's told to end the first.
      heard = "";
      await consoles.start("b", "web", { columns: 80, rows: 24 });
      await until("the second console", async () => {
        type("\r", "b");
        return heard.length > 0;
      });
      expect(ends.get("a")).toBe(
        "Somebody has opened this console somewhere else.",
      );
      expect(ends.has("b")).toBe(false);
      consoles.stop("b");
      // A window that is gone without a word doesn't keep it either.
      const other = new VmConsoles({
        socket: incus,
        open: (name, size) => settings().openConsole(name, size),
        send: () => {},
        waitingBytes: () => 0,
      });
      await other.start("c", "web", { columns: 80, rows: 24 });
      heard = "";
      await consoles.start("d", "web", { columns: 80, rows: 24 });
      await until("the console again", async () => {
        type("\r", "d");
        return heard.length > 0;
      });
      consoles.stop("d");
      other.stopAll();
    },
    3 * minute,
  );

  test(
    "grows, goes back to a snapshot, and comes back from there",
    async () => {
      const { address } = await vm();
      await inGuest(address!, "echo before > note; sync");
      await settings().saveVm("web");
      const [first] = (await vm()).states!;
      await inGuest(address!, "echo after > note; sync");

      toml = toml.replace('"8GiB"', '"11GB"');
      await apply("Change the VM web");
      await reached(address!);
      expect(await largestDisk(address!)).toBeWithin(11e9, 11e9 + 2 ** 20);
      const files = await inGuest(address!, "df -B1 --output=size / | tail -1");
      expect(Number(files)).toBeGreaterThan(9e9);
      expect(await inGuest(address!, "cat note")).toBe("after");

      const started = performance.now();
      await settings().undoVm("web", first!.id, step);
      const seconds = Math.round((performance.now() - started) / 1000);
      console.log(`Going back took ${seconds} seconds.`);
      await reached(address!);
      expect(await inGuest(address!, "cat note")).toBe("before");
      const [now] = (await vm()).states!;
      expect(now?.isBeforeUndo).toBe(true);
      await settings().undoVm("web", now!.id, step);
      await reached(address!);
      expect(await inGuest(address!, "cat note")).toBe("after");
      await settings().deleteVmState("web", first!.id);
      expect((await vm()).states!.map(({ id }) => id)).not.toContain(first!.id);
    },
    15 * minute,
  );

  test(
    "nothing touches its disk while another VM has it",
    async () => {
      const disk = `${pool}/vms/web`;
      const one = settings();
      const [state] = (await vm()).states!;
      await one.controlVm("web", "stop");
      // As a person makes it. The disk is the same device, by another name than the agent uses.
      await sh(`incus create --empty --vm other --storage default --device root,size=16MiB --config security.secureboot=false --config limits.memory=512MiB
        incus config device add other data disk source="$(readlink -f /dev/zvol/${disk})" boot.priority=10
        incus start other`);
      await expect(one.undoVm("web", state!.id)).rejects.toThrow(
        "web can't go back while other runs, because they have the same disk.",
      );
      await expect(one.controlVm("web", "start")).rejects.toThrow(
        "web can't start while other runs",
      );
      await sh("incus stop --force other");

      const before = toml;
      toml = toml.slice(0, toml.indexOf("[[vm]]"));
      await apply("Turn off the VM web");
      await expect(settings().deleteVm("web", disk)).rejects.toThrow(
        "other has the disk of web now, so it stays.",
      );
      expect(await sh(`zfs list -Ho name ${disk}`)).toBe(disk);
      await sh("incus delete other");
      toml = before;
      await apply("Change the VM web");
      await reached(await until("it again", async () => (await vm()).address));
    },
    10 * minute,
  );

  test(
    "boots an older copy on a new disk, then returns to the original with its newer data",
    async () => {
      const address = await until(
        "an address",
        async () => (await vm()).address,
      );
      const source = `${pool}/vms/web`;
      const disk = `${pool}/vms/recovered`;
      const vault = "sdvmcopies";
      const to = `${vault}/vms`;
      const original = toml;
      const copies = new VmCopies(run);
      const backup = { name: "web", disk: source, to, keep: 7 };
      const boot = async (expected: string) => {
        await apply("Change the VM web");
        await reached(address);
        expect((await vm()).disk).toBe(expected);
        return inGuest(address, "cat recovery-note");
      };
      const change = (input: Parameters<typeof changeVmDisk>[2]) => {
        const next = changeVmDisk(toml, "web", input);
        if ("mistake" in next) throw new Error(next.mistake);
        toml = next.text;
      };
      await sh(`truncate -s 24G ${folder}/copies
        zpool create -m /mnt/${vault} ${vault} ${folder}/copies`);
      try {
        toml =
          original.replace(
            `pools = ["${pool}"]`,
            `pools = ["${pool}", "${vault}"]`,
          ) +
          `
[[backup.vm]]
name = "web"
to = "${to}"
schedule = "0 4 * * *"
keep = 7
`;
        await inGuest(address, "echo saved > recovery-note; sync");
        await copies.copy(backup, step);
        const [point] = await copies.list(backup);
        if (!point) throw new Error("No VM disk copy was listed.");
        await inGuest(address, "echo newer > recovery-note; sync");
        await copies.restore(
          backup,
          { disk, snapshot: point.name, guid: point.guid },
          step,
        );
        expect(await sh(`test -b /dev/zvol/${disk} && echo ready`)).toBe(
          "ready",
        );
        expect(await inGuest(address, "cat recovery-note")).toBe("newer");
        change({ disk, to: `${vault}/vms-restored` });
        expect(await boot(disk)).toBe("saved");
        await inGuest(address, "echo changed > recovery-note; sync");
        change({ rollback: true });
        expect(await boot(source)).toBe("newer");
        expect(await sh(`zfs list -Ho name ${disk}`)).toBe(disk);
        expect(await copies.list(backup)).toEqual([point]);
      } finally {
        toml = original;
        await sh(`zpool destroy ${vault}`);
      }
    },
    10 * minute,
  );

  test(
    "goes, and its disk only when somebody wants that",
    async () => {
      const before = toml;
      toml = toml.slice(0, toml.indexOf("[[vm]]"));
      await apply("Turn off the VM web");
      await settings().deleteVm("web");
      expect(await sh("incus list --format csv --columns n")).toBe("");
      expect(await sh(`zfs list -Ho name ${pool}/vms/web`)).not.toBe("");
      // With its settings, it's back as it was.
      toml = before;
      await apply("Add the VM web");
      const address = await until("it again", async () => (await vm()).address);
      await reached(address);
      expect(await inGuest(address, "cat note")).toBe("after");
      toml = toml.slice(0, toml.indexOf("[[vm]]"));
      await apply("Turn off the VM web");
      await settings().deleteVm("web", `${pool}/vms/web`);
      expect(await sh(`zfs list -Ho name -r ${pool}`)).not.toContain("/web");
      expect(await sh(`cat /mnt/${pool}/vms/old.raw`)).toBe("mine");
    },
    10 * minute,
  );
});
