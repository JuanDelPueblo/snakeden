/** Disks on USB for a test in a virtual machine of QEMU, which can pull them out and plug them in. */
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { sh } from "./agent/backups/test-lab.ts";

export class UsbDisk {
  private readonly monitor: { host: string; port: number };
  private readonly id: string;

  /** `monitor` is where the one of QEMU listens, and `id` that of a drive that it has. */
  constructor(monitor: string, id: string) {
    const [host = "", port] = monitor.split(":");
    this.monitor = { host, port: Number(port) };
    this.id = id;
  }

  /** Answers with its device, such as "/dev/sda". */
  async plugIn(): Promise<string> {
    const before = blockDevices();
    await this.tell(
      `device_add usb-storage,id=usb-${this.id},drive=${this.id},serial=${this.id},removable=on,bus=usb.0`,
    );
    for (let tries = 0; tries < 300; tries++) {
      const name = blockDevices().find((one) => !before.includes(one));
      if (name) {
        sh(["udevadm", "settle"]);
        return `/dev/${name}`;
      }
      await Bun.sleep(100);
    }
    throw new Error(`The disk ${this.id} doesn't come.`);
  }

  /** Whatever Linux hasn't written to it by now is lost. */
  async pullOut(): Promise<void> {
    await this.tell(`device_del usb-${this.id}`);
  }

  private async tell(command: string): Promise<void> {
    let said = "";
    const line = await Bun.connect({
      ...{ hostname: this.monitor.host, port: this.monitor.port },
      socket: {
        data: (_, data) => {
          said += data.toString();
        },
      },
    });
    const prompts = () => said.split("(qemu)").length - 1;
    const until = async (count: number) => {
      for (let tries = 0; prompts() < count; tries++) {
        if (tries > 1000) throw new Error(`QEMU doesn't answer: ${said}`);
        await Bun.sleep(10);
      }
    };
    await until(1);
    line.write(`${command}\n`);
    await until(2);
    line.end();
    if (/error/i.test(said)) throw new Error(said);
  }
}

const blockDevices = () =>
  readdirSync("/sys/block").filter((name) => name.startsWith("sd"));

/** A partition table with one partition of the kind that Windows makes, as on a disk from a shop. */
export function partition(device: string): string {
  const windows = "EBD0A0A2-B9E5-4433-87C0-68B6B72699C7";
  const table = `label: gpt\nstart=1MiB, type=${windows}, name="Basic data partition"\n`;
  const { exitCode, stderr } = Bun.spawnSync(["sfdisk", "--quiet", device], {
    stdin: Buffer.from(table),
  });
  if (exitCode !== 0) throw new Error(stderr.toString());
  sh(["udevadm", "settle"]);
  return `${device}1`;
}

/** Shows what is on a disk, or changes it, and lets go of it again. */
export async function lookInto<T>(
  device: string,
  look: (folder: string) => T | Promise<T>,
  options = "ro",
): Promise<T> {
  const folder = "/run/snakeden-look";
  mkdirSync(folder, { recursive: true });
  sh(["mount", "-o", options, device, folder]);
  try {
    return await look(folder);
  } finally {
    sh(["umount", folder]);
  }
}

/** Everything about everything in a folder: names, kinds, owners, rights, times, links and what is inside. */
export function everythingIn(top: string): Record<string, string> {
  const all: Record<string, string> = {};
  /** Two names of one file have the same number here. */
  const files = new Map<number, number>();
  const walk = (inside: Buffer) => {
    const path = Buffer.concat([Buffer.from(`${top}/`), inside]);
    const about = lstatSync(path);
    const facts = [about.mode.toString(8), about.uid, about.gid];
    if (about.isFile()) {
      const hash = new Bun.CryptoHasher("sha256");
      const file = openSync(path, "r");
      const part = Buffer.alloc(1024 * 1024);
      for (let size; (size = readSync(file, part)) > 0;) {
        hash.update(part.subarray(0, size));
      }
      closeSync(file);
      if (about.nlink > 1 && !files.has(about.ino)) {
        files.set(about.ino, files.size);
      }
      const link = files.get(about.ino) ?? "alone";
      facts.push(about.size, Math.floor(about.mtimeMs), link);
      facts.push(hash.digest("hex"));
    }
    if (about.isSymbolicLink()) facts.push(readlinkSync(path));
    if (inside.length > 0) all[inside.toString("latin1")] = facts.join(" ");
    if (!about.isDirectory()) return;
    for (const name of readdirSync(path, { encoding: "buffer" })) {
      const between = inside.length > 0 ? [inside, Buffer.from("/")] : [];
      walk(Buffer.concat([...between, name]));
    }
  };
  walk(Buffer.alloc(0));
  return Object.fromEntries(Object.entries(all).toSorted());
}

/** Whether exFAT has a note on the disk that nobody has closed it. */
export function isLeftOpen(device: string): boolean {
  const start = Buffer.alloc(512);
  const file = openSync(device, "r");
  readSync(file, start, 0, 512, 0);
  closeSync(file);
  return (start.readUInt16LE(106) & 2) !== 0;
}

/**
 * Breaks the entry of a file in its folder, as when only a part of a change has reached the disk. The
 * answer undoes it. The name has to be the only one of its kind, and nothing may use the disk.
 */
export function breakEntry(device: string, name: string): () => void {
  // Longer names are in several places.
  const wanted = Buffer.from(name.slice(0, 15), "utf16le");
  const file = openSync(device, "r+");
  const step = 4 * 1024 * 1024;
  const part = Buffer.alloc(step + 512);
  let at = -1;
  for (let start = 0, size; at < 0; start += step) {
    size = readSync(file, part, 0, part.length, start);
    if (size <= 0) break;
    const found = part.subarray(0, size).indexOf(wanted);
    if (found >= 0) at = start + found;
  }
  closeSync(file);
  if (at < 0) throw new Error(`${name} isn't on ${device}.`);
  const put = (text: string) => {
    const file = openSync(device, "r+");
    writeSync(file, Buffer.from(text, "utf16le"), 0, 2, at);
    closeSync(file);
    sh(["blockdev", "--flushbufs", device]);
  };
  put("X");
  return () => put(name[0]!);
}

/** Says on an exFAT that nobody has closed it. */
export function leaveOpen(device: string): void {
  const file = openSync(device, "r+");
  const start = Buffer.alloc(512);
  readSync(file, start, 0, 512, 0);
  start.writeUInt16LE(start.readUInt16LE(106) | 2, 106);
  writeSync(file, start, 0, 512, 0);
  closeSync(file);
  sh(["blockdev", "--flushbufs", device]);
}

export const linkOf = (uuid: string) => join("/dev/disk/by-uuid", uuid);
export const isLinked = (uuid: string) => existsSync(linkOf(uuid));
