import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A Debian on Btrfs in a virtual machine, with more disks, a console and a second address, for the tests of
 * what SnakeDen does with a whole machine. The disk comes from image/test/debian/install.sh, which is
 * Debian's own installer with the answers of docs/debian.md.
 *
 * DEBIAN_BTRFS_DISK is such a disk that is here already, with the key next to it as key and key.pub.
 * DEBIAN_PROXY is a proxy for packages, such as http://10.0.2.2:3142. DEBIAN_VM_KEEP=1 leaves the folder.
 */

const minute = 60_000;
export type Result = { code: number; out: string };

export async function start(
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
export async function must(...command: string[]): Promise<string> {
  const { code, out } = await start(command, { ms: 30 * minute });
  if (code !== 0) throw new Error(`${command.join(" ")}\n${out}`);
  return out;
}

export type VmOptions = {
  /** Every test has its own, so that several can run next to each other. */
  firstPort: number;
  memory?: number;
  cpus?: number;
  /** The serial number and the size in GB of more disks. */
  disks?: Record<string, number>;
  /**
   * The name and the size in GB of disks on USB. They're out at first. What runs in the VM plugs them in
   * with `UsbDisk` of src/test-usb.ts, through the monitor at `usbMonitor`.
   */
  usb?: Record<string, number>;
  /** What the other computers of the network reach: a name, the address in the VM and the port there. */
  reach?: Record<string, [address: string, port: number]>;
};

/** The addresses in the network of QEMU. Its router is 10.0.2.2, which is also the computer of the test. */
export const addresses = { first: "10.0.2.15", own: "10.0.2.50" } as const;

export class DebianVm {
  private folder = "";
  private qemu: Bun.Subprocess | undefined;
  private readonly ports: Record<string, number>;
  private base = "";

  constructor(private readonly options: VmOptions) {
    const reach = Object.keys(options.reach ?? {});
    const names = ["ssh", "sshOwn", "usbMonitor", ...reach];
    this.ports = Object.fromEntries(
      names.map((name, index) => [name, options.firstPort + index]),
    );
  }

  at(name: string): string {
    return join(this.folder, name);
  }

  /** On the computer of the test, for something in `reach`. */
  port(name: string): number {
    return this.ports[name]!;
  }

  /** Where a program in the VM reaches the monitor of QEMU. */
  get usbMonitor(): string {
    return `10.0.2.2:${this.port("usbMonitor")}`;
  }

  get isRunning(): boolean {
    return this.qemu !== undefined && this.qemu.exitCode === null;
  }

  async create(): Promise<void> {
    this.folder = mkdtempSync(
      join(process.env.DEBIAN_VM_FOLDER ?? tmpdir(), "debian-vm-"),
    );
    const { DEBIAN_BTRFS_DISK } = process.env;
    if (DEBIAN_BTRFS_DISK) {
      this.base = DEBIAN_BTRFS_DISK;
      for (const name of ["key", "key.pub"]) {
        copyFileSync(join(this.base, "..", name), this.at(name));
      }
    } else {
      this.base = this.at("system.raw");
      const key = this.at("key");
      await must("ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", key);
      await must("truncate", "-s", "24G", this.base);
      const install = join(import.meta.dir, "../image/test/debian/install.sh");
      await must(install, this.base, this.at("key.pub"));
    }
    await must("chmod", "600", this.at("key"));
    const format = this.base.endsWith(".qcow2") ? "qcow2" : "raw";
    await must(
      ...["qemu-img", "create", "-q", "-f", "qcow2", "-F", format],
      ...["-b", this.base, this.at("system.qcow2")],
    );
    const { disks, usb } = this.options;
    for (const [name, size] of Object.entries({ ...disks, ...usb })) {
      await must("truncate", "-s", `${size}G`, this.at(`${name}.raw`));
    }
    copyFileSync("/usr/share/OVMF/OVMF_VARS_4M.fd", this.at("vars.fd"));
  }

  /** Switches it on. `without` are disks whose cable is out. */
  async powerOn({ without = [] }: { without?: string[] } = {}): Promise<void> {
    const { memory = 3072, cpus = 4, disks = {}, reach = {} } = this.options;
    const usb = Object.keys(this.options.usb ?? {});
    const forwards = Object.entries({
      ssh: [addresses.first, 22] as const,
      sshOwn: [addresses.own, 22] as const,
      ...reach,
    }).map(
      ([name, [address, port]]) =>
        `hostfwd=tcp:127.0.0.1:${this.port(name)}-${address}:${port}`,
    );
    const disk = (serial: string, file: string, format: string) => [
      "-drive",
      // Whatever is written is lost with the computer of the test anyway.
      `if=none,id=${serial},format=${format},cache=unsafe,discard=unmap,file=${file}`,
      ...["-device", `virtio-blk-pci,drive=${serial},serial=${serial}`],
    ];
    const flash = "if=pflash,format=raw";
    this.qemu = Bun.spawn(
      [
        ...["qemu-system-x86_64", "-machine", "q35,smm=on,accel=kvm"],
        ...["-cpu", "host", "-smp", `${cpus}`, "-m", `${memory}`],
        ...["-display", "none", "-vga", "std"],
        ...[
          "-drive",
          `${flash},readonly=on,file=/usr/share/OVMF/OVMF_CODE_4M.fd`,
        ],
        ...["-drive", `${flash},file=${this.at("vars.fd")}`],
        ...disk("system", this.at("system.qcow2"), "qcow2"),
        ...Object.keys(disks)
          .filter((name) => !without.includes(name))
          .flatMap((name) => disk(name, this.at(`${name}.raw`), "raw")),
        ...["-netdev", `user,id=net,${forwards.join()}`],
        // In the same place as during the installation, or it would have another name.
        ...["-device", "virtio-net-pci,netdev=net,addr=0x10,romfile="],
        ...["-device", "virtio-rng-pci"],
        ...["-serial", `file:${this.at("serial.log")}`],
        ...["-monitor", `unix:${this.at("monitor")},server=on,wait=off`],
        ...(usb.length > 0
          ? [
              ...["-device", "qemu-xhci,id=usb", "-monitor"],
              `tcp:127.0.0.1:${this.port("usbMonitor")},server=on,wait=off`,
            ]
          : []),
        // With -drive, QEMU can stand still when such a disk is pulled out while somebody writes to it.
        ...usb.flatMap((name) => [
          "-blockdev",
          `driver=raw,node-name=${name},file.driver=file,file.filename=${this.at(`${name}.raw`)}`,
        ]),
      ],
      { stdout: "ignore", stderr: "inherit" },
    );
    await this.untilUp(4 * minute);
  }

  /** Pulls the plug. */
  async cut(): Promise<void> {
    this.qemu?.kill("SIGKILL");
    await this.qemu?.exited;
  }

  async untilOff(ms = 3 * minute): Promise<void> {
    await Promise.race([
      this.qemu?.exited,
      Bun.sleep(ms).then(() => {
        throw new Error(
          `The machine doesn't switch itself off.\n${this.serial().slice(-3000)}`,
        );
      }),
    ]);
  }
  async powerOff(): Promise<void> {
    await this.attempt("systemctl poweroff");
    await this.untilOff();
  }

  async remove(): Promise<void> {
    await this.cut();
    if (this.folder && !process.env.DEBIAN_VM_KEEP) {
      rmSync(this.folder, { recursive: true, force: true });
    }
  }

  /** As root on the machine, at its first address or at the one of machine.toml, whichever answers. */
  attempt(
    script: string,
    input: Uint8Array | string = "",
    ms?: number,
  ): Promise<Result> {
    return start([...this.ssh(), script], { input, ms });
  }
  private last = "ssh";
  private ssh(name = this.last): string[] {
    return [
      ...["ssh", "-q", "-F", "none", "-p", `${this.port(name)}`],
      ...["-o", "StrictHostKeyChecking=no", "-o", "ConnectTimeout=4"],
      ...["-o", "UserKnownHostsFile=/dev/null", "-o", "IdentitiesOnly=yes"],
      ...["-o", "ServerAliveInterval=5", "-i", this.at("key")],
      "root@127.0.0.1",
    ];
  }
  /** Where the machine answers now: "ssh" for the first address, "sshOwn" for that of machine.toml. */
  async findAddress(): Promise<"ssh" | "sshOwn" | undefined> {
    const names = ["ssh", "sshOwn"] as const;
    const found = await Promise.all(
      names.map(
        async (name) =>
          (await start([...this.ssh(name), "true"], { ms: 8_000 })).code === 0,
      ),
    );
    const name = names[found.indexOf(true)];
    if (name) this.last = name;
    return name;
  }
  async on(script: string, input?: Uint8Array | string, ms?: number) {
    const { code, out } = await this.attempt(script, input, ms);
    if (code !== 0) throw new Error(`${script}\nended with ${code}\n${out}`);
    return out;
  }
  async untilUp(ms = 2 * minute): Promise<void> {
    for (const end = performance.now() + ms; ;) {
      if (await this.findAddress()) return;
      if (!this.isRunning) throw new Error("QEMU has ended.");
      if (performance.now() > end) {
        throw new Error(
          `The VM can't be reached.\n${this.serial().slice(-3000)}`,
        );
      }
      await Bun.sleep(500);
    }
  }

  private bootId = async () =>
    (await this.attempt("cat /proc/sys/kernel/random/boot_id", "", 8_000)).out;
  /** Restarts it, or does what `how` does for that, and waits until it's back and has started everything. */
  async restart(
    how: () => Promise<unknown> = () => this.attempt("systemctl reboot"),
    ms = 4 * minute,
  ): Promise<void> {
    const before = await this.bootId();
    await how();
    await this.untilRestarted(before, ms);
  }
  private async untilRestarted(before: string, ms: number): Promise<void> {
    for (const end = performance.now() + ms; ; await Bun.sleep(500)) {
      await this.untilUp(ms);
      const now = await this.bootId();
      if (/^[0-9a-f-]{36}$/.test(now) && now !== before) break;
      if (performance.now() > end) {
        throw new Error(
          `The machine doesn't restart.\n${this.serial().slice(-3000)}`,
        );
      }
    }
    await this.attempt("timeout 90 systemctl is-system-running --wait");
  }

  serial(): string {
    return existsSync(this.at("serial.log"))
      ? readFileSync(this.at("serial.log"), "latin1")
      : "";
  }
  /** Waits for a text on the serial port that comes after the first `from` letters. */
  async untilSaid(text: RegExp, from: number, ms = minute): Promise<void> {
    for (const end = performance.now() + ms; ; await Bun.sleep(200)) {
      if (text.test(this.serial().slice(from))) return;
      if (performance.now() > end) {
        throw new Error(
          `No ${text} in: ${this.serial().slice(from).slice(-3000)}`,
        );
      }
    }
  }
  async monitor(command: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const line = createConnection(this.at("monitor"));
      line.once("error", reject);
      line.once("data", () => line.end(`${command}\n`));
      line.once("close", () => resolve());
      line.resume();
    });
  }
  async press(...keys: string[]): Promise<void> {
    for (const key of keys) {
      await this.monitor(`sendkey ${key}`);
      await Bun.sleep(150);
    }
  }

  /** The program that does with this machine what the agent does (debian-change-child.ts). */
  async bringChild(): Promise<void> {
    await must(
      ...["bun", "build", "--compile", "--target=bun-linux-x64-baseline"],
      join(import.meta.dir, "agent/machine/debian-change-child.ts"),
      ...["--outfile", this.at("child")],
    );
    await this.on(
      "mkdir -p /var/lib/snakeden/machine && chmod 700 /var/lib/snakeden && gzip -d > /usr/local/bin/child && chmod 755 /usr/local/bin/child",
      Bun.gzipSync(readFileSync(this.at("child")), { level: 1 }),
    );
  }

  /**
   * One command of it. It runs as a service, because the line can break when the network changes, and this
   * waits for its end. Everything it says is in /run/child.out.
   */
  async child<T = Record<string, never>>(
    command: string,
    {
      toml,
      env = {},
      ms = 15 * minute,
    }: { toml?: string; env?: Record<string, string>; ms?: number } = {},
  ): Promise<T> {
    const quote = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`;
    const variables = Object.entries(env).map(
      ([name, value]) => `export ${name}=${quote(value)}\n`,
    );
    const words = toml === undefined ? command : `${command} /run/machine.toml`;
    await this.on("rm -f /run/child.*; cat > /run/machine.toml", toml ?? "");
    await this.on(
      "cat > /run/child.sh; systemd-run --quiet --collect --unit=child sh /run/child.sh",
      `${variables.join("")}child ${words} >/run/child.part 2>/run/child.steps
mv /run/child.part /run/child.out\n`,
    );
    for (const end = performance.now() + ms; ; await Bun.sleep(400)) {
      const { code, out } = await this.attempt("cat /run/child.out", "", 8_000);
      if (code === 0 && out) {
        try {
          return JSON.parse(out.split("\n").at(-1)!);
        } catch {
          throw new Error(`"${command}" said: ${out}`);
        }
      }
      if (code !== 0) await this.findAddress();
      if (performance.now() > end) {
        const { out: steps } = await this.attempt("cat /run/child.steps");
        throw new Error(`"${command}" doesn't end. It did:\n${steps}`);
      }
    }
  }
}
