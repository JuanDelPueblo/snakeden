import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findImage } from "../../config/vm-images.ts";
import { VmConsoles } from "../vm-console.ts";
import { TestMachine } from "./test-machine.ts";
import { download, readSums } from "./vm-disks.ts";

const key = `ssh-ed25519 ${"A".repeat(68)} sam@laptop`;
let machine: TestMachine;
const toml = (more: string) => `pools = ["tank"]

[[vm]]
name = "dev"
cpus = 2
memory = "2GiB"
disk = "tank/vms/dev"
mac = "02:00:00:12:34:56"
${more}

[network]
address = "192.0.2.10/24"
gateway = "192.0.2.1"
dns = []
bridge = "br0"
`;
const fromImage = `size = "32GiB"
image = "debian-13"
login = "sam"
ssh_keys = ["${key}"]`;
beforeEach(() => {
  machine = new TestMachine();
  machine.addPool("tank", { "tank/photos": {} });
  machine.toml = toml(fromImage);
});
afterEach(() => machine.remove());

const image = () => join(machine.folder, "debian.qcow2");
const settings = () =>
  machine.settings({
    async getImage() {
      writeFileSync(image(), "a whole system");
      return image();
    },
  });
const apply = async () => {
  const one = settings();
  return await one.apply((await one.look()).id);
};
const volume = (name = "tank/vms/dev") => join(machine.paths.dev, "zvol", name);

test("a VM begins with an image, and its first start makes the user", async () => {
  const { changes } = await settings().look();
  const add = changes.find(({ title }) => title === "Add the VM dev");
  expect(add!.details).toContain(
    "Its new disk has 32 GiB and begins with Debian 13.",
  );
  expect((await apply()).failed).toEqual([]);
  expect(readFileSync(volume(), "utf8")).toBe("a whole system");
  expect(machine.datasets.get("tank/vms/dev")).toMatchObject({ size: 32 });
  expect([...machine.datasets.keys()]).not.toContain("tank/vms/dev-unfinished");

  const dev = machine.instances.get("dev")!;
  expect(dev.status).toBe("Running");
  const { seed } = dev.devices;
  expect(seed).toMatchObject({ type: "disk", readonly: "true" });
  const text = readFileSync(seed!.source!, "latin1");
  expect(text).toContain("#cloud-config");
  expect(text).toContain(key);
  expect(text).toContain("ping -c 3 192.0.2.10");
  // Nothing is left to do, also when the image isn't there any more.
  rmSync(image());
  expect((await settings().look()).changes).toEqual([]);

  machine.addresses.set("dev", "192.0.2.77");
  expect((await settings().state()).vms[0]).toMatchObject({
    ...{ state: "running", address: "192.0.2.77" },
  });
});

test("an ISO starts while the disk is empty, and can go afterwards", async () => {
  machine.toml = toml('size = "8GiB"\niso = "/mnt/tank/photos/linux.iso"');
  writeFileSync(join(machine.paths.mnt, "tank/photos/linux.iso"), "");
  expect((await apply()).failed).toEqual([]);
  const { devices } = machine.instances.get("dev")!;
  expect(devices.iso).toEqual({
    ...{ type: "disk", source: "/mnt/tank/photos/linux.iso", readonly: "true" },
    "boot.priority": "5",
  });
  expect(devices).not.toHaveProperty("seed");
  machine.toml = toml('size = "8GiB"');
  expect((await apply()).failed).toEqual([]);
  expect(machine.instances.get("dev")!.devices).not.toHaveProperty("iso");
});

test("a disk can grow, but not shrink", async () => {
  await apply();
  machine.toml = machine.toml.replace("32GiB", "64GiB");
  const { changes } = await settings().look();
  expect(changes[0]).toMatchObject({
    title: "Change the VM dev",
    details: expect.arrayContaining(["Its disk grows to 64 GiB."]),
    warning: "dev shuts down and starts again.",
  });
  expect((await apply()).failed).toEqual([]);
  expect(machine.datasets.get("tank/vms/dev")).toMatchObject({ size: 64 });
  machine.toml = machine.toml.replace("64GiB", "16GiB");
  expect((await settings().look()).problems[0]?.text).toContain(
    "a disk can't get smaller",
  );
});

test("an image that is too large for the disk leaves nothing behind", async () => {
  machine.imageSize = 40 * 2 ** 30;
  const { failed } = await apply();
  expect(failed.at(-1)?.problem).toBe(
    'Debian 13 needs a disk with at least 40 GiB. Write that in "size".',
  );
  expect([...machine.datasets.keys()].join()).not.toContain("vms");
});

test("a VM that comes back with another disk is a new one", async () => {
  await apply();
  const before = machine.toml;
  machine.toml = 'pools = ["tank"]\n';
  await apply();
  expect(machine.instances.get("dev")!.status).toBe("Stopped");
  machine.toml = before
    .replace('"tank/vms/dev"', '"tank/vms/dev-2"')
    .replace('"sam"', '"ada"');
  expect((await apply()).failed).toEqual([]);
  const { devices, status } = machine.instances.get("dev")!;
  expect(status).toBe("Running");
  expect(devices.disk!.source).toBe("/dev/zvol/tank/vms/dev-2");
  const seed = readFileSync(devices.seed!.source!, "latin1");
  expect(seed).toContain('"name": "ada"');
});

test("half a disk is never used, and is made anew", async () => {
  machine.broken.set("qemu-img convert", "I/O error");
  const { failed } = await apply();
  expect(failed[0]?.problem).toContain("Couldn't write Debian 13");
  expect(machine.datasets.has("tank/vms/dev")).toBe(false);
  machine.broken.clear();
  expect((await apply()).failed).toEqual([]);
  expect(machine.datasets.has("tank/vms/dev-unfinished")).toBe(false);

  // Whatever a person has made under that name stays.
  machine.toml = toml(fromImage).replaceAll("dev", "other");
  machine.toml = machine.toml.replace("12:34:56", "12:34:57");
  machine.datasets.set("tank/vms/other-unfinished", { type: "volume" });
  expect((await apply()).failed.at(-1)?.problem).toBe(
    "There already is something called tank/vms/other-unfinished. Rename it.",
  );
});

test("a VM is only deleted after it's gone from the file, and its disk only when asked", async () => {
  await apply();
  const without = `pools = ["tank"]\n`;
  await expect(settings().deleteVm("dev", true)).rejects.toThrow(
    "dev is still a VM of this machine",
  );
  machine.toml = without;
  await apply();
  await settings().deleteVm("dev", false);
  expect(machine.instances.size).toBe(0);
  expect(machine.datasets.has("tank/vms/dev")).toBe(true);
  expect(readdirSync(join(machine.paths.data, "seeds"))).toEqual([]);

  machine.toml = toml(fromImage);
  await apply();
  machine.toml = without;
  await apply();
  await settings().deleteVm("dev", true);
  expect(machine.datasets.has("tank/vms/dev")).toBe(false);
  // Asked again, there is nothing left that could be deleted.
  await settings().deleteVm("dev", true);
});

test("a VM goes back to an earlier state, and comes back from there", async () => {
  await apply();
  const one = settings();
  const states = async () => (await one.state()).vms[0]!.states!;
  expect(await states()).toEqual([]);
  await one.saveVm("dev");
  const [first] = await states();
  expect(first).toEqual({
    ...{ id: "20260301T120000Z", at: "2026-03-01T12:00:00.000Z" },
  });

  // Longer than one piece, and it differs only in the middle.
  const other = `${"a".repeat(100_000)} was here`;
  writeFileSync(volume(), other);
  machine.time = new Date("2026-03-02T12:00:00Z");
  machine.incusChanges = [];
  await one.undoVm("dev", first!.id);
  expect(readFileSync(volume(), "utf8").replaceAll("\0", "")).toBe(
    "a whole system",
  );
  expect(machine.incusChanges).toEqual([
    ...["instances/dev/state stop", "instances/dev", "instances/dev"],
    "instances/dev/state start",
  ]);
  const dev = machine.instances.get("dev")!;
  expect(dev).toMatchObject({
    ...{ status: "Running", config: { "boot.autostart": "true" } },
  });
  const [now, before] = await states();
  expect(now).toMatchObject({ isBeforeUndo: true });
  expect(before).toEqual(first!);
  machine.time = new Date("2026-03-03T12:00:00Z");
  await one.undoVm("dev", now!.id);
  expect(readFileSync(volume(), "utf8")).toBe(other);
  expect((await one.look()).changes).toEqual([]);

  await one.deleteVmState("dev", first!.id);
  expect(await states()).toHaveLength(2);
  await expect(one.undoVm("dev", first!.id)).rejects.toThrow(
    "This state of dev isn't there anymore.",
  );
  // What somebody else has saved is nobody's business here.
  machine.snapshots.set("tank/vms/dev@snakeden-saved-20260101T000000Z", {});
  await expect(one.deleteVmState("dev", "20260101T000000Z")).rejects.toThrow(
    "isn't there anymore",
  );
});

test("a VM whose way back was interrupted stays off until it's done", async () => {
  await apply();
  const one = settings();
  await one.saveVm("dev");
  const [first] = (await one.state()).vms[0]!.states!;
  writeFileSync(volume(), "a newer system");
  machine.time = new Date("2026-03-02T12:00:00Z");
  const hidden = `${volume("tank/vms/dev@snakeden-saved-20260301T120000Z")}.hidden`;
  const content = readFileSync(hidden);
  rmSync(hidden);
  mkdirSync(hidden.replace(".hidden", ""));
  await expect(one.undoVm("dev", first!.id)).rejects.toThrow();

  const next = settings();
  await next.recover();
  await next.repair();
  const dev = machine.instances.get("dev")!;
  expect(dev).toMatchObject({
    ...{ status: "Stopped", config: { "boot.autostart": "false" } },
  });
  const { changes, problems } = await next.look();
  expect(changes).toEqual([]);
  expect(problems[0]?.text).toContain("was interrupted");
  await expect(next.controlVm("dev", "start")).rejects.toThrow("Go back again");
  expect((await next.state()).vms[0]).toMatchObject({
    ...{ state: "stopped", problem: expect.stringContaining("interrupted") },
  });

  rmSync(hidden.replace(".hidden", ""), { recursive: true });
  writeFileSync(hidden, content);
  await next.undoVm("dev", first!.id);
  expect(readFileSync(volume(), "utf8")).toBe("a whole system");
  expect(dev.status).toBe("Running");
  // The state from before the first try is the one to come back to, and there is no half one.
  expect((await next.state()).vms[0]!.states).toHaveLength(2);
});

test("a VM without its disk or its people is a mistake", async () => {
  for (const [more, problem] of [
    ['size = "8GB"', 'Write it like "32GiB"'],
    ['size = "8GiB"\nimage = "arch"', "These are known: debian-13"],
    ['size = "8GiB"\nimage = "debian-13"', "Nobody could sign in."],
    ['size = "2GiB"\nimage = "debian-13"', "at least 3 GiB"],
    [`image = "debian-13"\nlogin = "sam"\nssh_keys = ["${key}"]`, '"size"'],
    ['ssh_keys = ["command=\\"rm\\" ssh-ed25519 AAAA"]', "Write a public key"],
    ['size = "8GiB"\niso = "/etc/shadow.iso"', "below /mnt"],
  ]) {
    machine.toml = toml(more!);
    await expect(settings().look()).rejects.toThrow(problem);
  }
});

test("the places on the pools can be chosen from", async () => {
  const { mnt } = machine.paths;
  for (const path of ["photos/2025/deep/deeper", ".hidden/x", 'bad"name']) {
    mkdirSync(join(mnt, "tank", path), { recursive: true });
  }
  writeFileSync(join(mnt, "tank/photos/linux.ISO"), "1234");
  machine.datasets.set("tank/old", { type: "volume" });
  expect(await settings().findPlaces()).toEqual({
    pools: [{ name: "tank", freeBytes: 500 * 2 ** 30 }],
    folders: [
      ...["/mnt/tank", "/mnt/tank/photos", "/mnt/tank/photos/2025"],
      "/mnt/tank/photos/2025/deep",
    ],
    isos: [{ path: "/mnt/tank/photos/linux.ISO", bytes: 4 }],
    disks: ["tank/old"],
  });
});

test("the console is open for one at a time, and only while the VM runs", async () => {
  await apply();
  const told: string[] = [];
  const consoles = new VmConsoles({
    socket: machine.paths.incus,
    open: (vm, size) => settings().openConsole(vm, size),
    send(message) {
      if (message.type === "console") {
        const text = Buffer.from(message.data, "base64").toString();
        told.push(`${message.id}: ${text}`);
      }
      if (message.type === "console-end") {
        told.push(`${message.id} ended ${message.problem ?? ""}`.trim());
      }
    },
    waitingBytes: () => 0,
  });
  const until = async (line: string) => {
    for (let i = 0; !told.includes(line); i++) {
      if (i > 200) throw new Error(`Not told: ${line}. But: ${told.join()}`);
      await Bun.sleep(10);
    }
  };
  const size = { columns: 80, rows: 24 };
  await consoles.start("a", "dev", size);
  await until("a: login: ");
  consoles.input("a", Buffer.from("sam\r").toString("base64"));
  await until("a: sam\r");
  consoles.resize("a", { columns: 100, rows: 30 });
  await consoles.start("b", "dev", size);
  await until("a ended Somebody has opened this console somewhere else.");
  await until("b: login: ");
  expect(machine.typed).toContain(
    '{"command":"window-resize","args":{"width":"100","height":"30"}}',
  );
  consoles.stop("b");
  await until("b ended");

  // A VM that writes a lot can't make the den close the line of its machine.
  await consoles.start("f", "dev", size);
  await until("f: login: ");
  const before = told.length;
  for (let i = 0; i < 100; i++) {
    consoles.input("f", Buffer.from(`line ${i}\n`).toString("base64"));
    await Bun.sleep(3);
  }
  await Bun.sleep(300);
  expect(told.slice(before).join("")).toContain("line 99\n");
  expect(told.length - before).toBeLessThan(12);
  consoles.stop("f");

  // It was closed before Incus had an answer.
  const start = consoles.start("c", "dev", size);
  consoles.stop("c");
  await start;
  expect(told.filter((line) => line.startsWith("c"))).toEqual([]);
  await consoles.start("d", "nobody", size);
  await until("d ended This machine has no VM named nobody.");
  await settings().controlVm("dev", "stop");
  await consoles.start("e", "dev", size);
  await until("e ended dev isn't running. Start it first.");
});

test("only an image with the right checksum is used, and kept", async () => {
  const folder = mkdtempSync(join(tmpdir(), "images-"));
  using log = spyOn(console, "error").mockImplementation(() => {});
  try {
    const fedora = findImage("fedora-44")!;
    const file = "Fedora-Cloud-Base-Generic-44-1.7.x86_64.qcow2";
    const sum = createHash("sha256").update("good").digest("hex");
    let content = "bad";
    const asked: string[] = [];
    const get = (async (url: string) => {
      const name = url.slice(fedora.folder.length);
      asked.push(name);
      if (name === "") {
        return new Response(
          '<a href="Fedora-Cloud-44-1.7-x86_64-CHECKSUM">x</a>',
        );
      }
      return new Response(
        name === file
          ? content
          : `SHA256 (other) = 1\nSHA256 (${file}) = ${sum}`,
      );
    }) as unknown as typeof fetch;
    const run = () => download(fedora, { data: folder }, () => {}, get);
    await expect(run()).rejects.toThrow("another checksum");
    expect(readdirSync(join(folder, "images"))).toEqual([]);
    content = "good";
    const path = await run();
    expect(readFileSync(path, "utf8")).toBe("good");
    asked.length = 0;
    expect(await run()).toBe(path);
    expect(asked).not.toContain(file);
    expect(existsSync(path)).toBe(true);
  } finally {
    rmSync(folder, { recursive: true });
  }
  expect(log).not.toHaveBeenCalled();
  const other = "b".repeat(128);
  expect(readSums(`${other}  debian.qcow2\nnothing\n${other} *x.img`)).toEqual([
    ["debian.qcow2", other],
    ["x.img", other],
  ]);
});
