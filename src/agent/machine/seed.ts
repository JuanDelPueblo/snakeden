import type { Machine } from "../../config/machine.ts";

type Vm = Machine["vms"][number];

/**
 * What a new system reads at its first start, as cloud-init wants it: a small disk with the name CIDATA and
 * two files. https://docs.cloud-init.io/en/latest/reference/datasources/nocloud.html
 */
export function seedOf(
  { name, login, sshKeys }: Pick<Vm, "name" | "login" | "sshKeys">,
  /** An address of the machine. A VM that has spoken with it is known there by its own address. */
  neighbour: string | undefined,
): Buffer {
  const settings = {
    hostname: name,
    users: [
      {
        name: login,
        groups: "sudo, wheel, adm, systemd-journal",
        sudo: "ALL=(ALL) NOPASSWD:ALL",
        shell: "/bin/bash",
        lock_passwd: true,
        ssh_authorized_keys: sshKeys ?? [],
      },
    ],
    ssh_pwauth: false,
    disable_root: true,
    ...(neighbour && {
      runcmd: [["sh", "-c", `ping -c 3 ${neighbour} || true`]],
    }),
  };
  return smallDisk("CIDATA", {
    // JSON is YAML too.
    "user-data": `#cloud-config\n${JSON.stringify(settings, null, 2)}\n`,
    "meta-data": `${JSON.stringify({ "instance-id": `snakeden-${name}`, "local-hostname": name })}\n`,
  });
}

const sector = 512;
/** Large enough that no reader takes it for FAT12, and mostly empty. */
const sectors = 16_384;
const perCluster = 1;
const reserved = 1;
const tables = 2;
const perTable = 64;
const rootEntries = 512;
const rootSectors = (rootEntries * 32) / sector;
const dataStart = reserved + tables * perTable + rootSectors;

/** A disk with FAT16 and some small files, because no program on the machine can make one. */
export function smallDisk(
  label: string,
  files: Record<string, string>,
): Buffer {
  const disk = Buffer.alloc(sectors * sector);
  const name = label.padEnd(11).slice(0, 11);
  disk.set([0xeb, 0x3c, 0x90], 0);
  disk.write("SNAKEDEN", 3, "latin1");
  disk.writeUInt16LE(sector, 11);
  disk.writeUInt8(perCluster, 13);
  disk.writeUInt16LE(reserved, 14);
  disk.writeUInt8(tables, 16);
  disk.writeUInt16LE(rootEntries, 17);
  disk.writeUInt16LE(sectors, 19);
  disk.writeUInt8(0xf8, 21);
  disk.writeUInt16LE(perTable, 22);
  disk.writeUInt16LE(32, 24);
  disk.writeUInt16LE(2, 26);
  disk.writeUInt8(0x80, 36);
  disk.writeUInt8(0x29, 38);
  disk.writeUInt32LE(0x5da4e0de, 39);
  disk.write(name, 43, "latin1");
  disk.write("FAT16   ", 54, "latin1");
  disk.writeUInt16LE(0xaa55, 510);

  const fat = new Uint16Array(perTable * (sector / 2));
  fat.set([0xfff8, 0xffff], 0);
  const root = Buffer.alloc(rootSectors * sector);
  let place = 0;
  const add = (entry: Buffer) => {
    entry.copy(root, place);
    place += 32;
  };
  const volume = Buffer.alloc(32);
  volume.write(name, 0, "latin1");
  volume.writeUInt8(0x08, 11);
  add(volume);

  let cluster = 2;
  for (const [index, [file, text]] of Object.entries(files).entries()) {
    const content = Buffer.from(text);
    const count = Math.max(1, Math.ceil(content.length / sector));
    if (cluster + count >= perTable * 256) throw new Error("It's too much.");
    content.copy(disk, (dataStart + cluster - 2) * sector);
    for (let i = 0; i < count; i++) {
      fat[cluster + i] = i === count - 1 ? 0xffff : cluster + i + 1;
    }
    // Its real name doesn't fit into the old kind of entry, which only has a number for it.
    const short = Buffer.from(`FILE~${index + 1}`.padEnd(11), "latin1");
    for (const part of longName(file, short)) add(part);
    const entry = Buffer.alloc(32);
    short.copy(entry);
    entry.writeUInt8(0x20, 11);
    // 1 January 2026
    entry.writeUInt16LE(((2026 - 1980) << 9) | (1 << 5) | 1, 24);
    entry.writeUInt16LE(cluster, 26);
    entry.writeUInt32LE(content.length, 28);
    add(entry);
    cluster += count;
  }
  for (let copy = 0; copy < tables; copy++) {
    Buffer.from(fat.buffer).copy(disk, (reserved + copy * perTable) * sector);
  }
  root.copy(disk, (reserved + tables * perTable) * sector);
  return disk;
}

/** The entries before a file that hold its real name, 13 characters in each, the last part first. */
function longName(name: string, short: Buffer): Buffer[] {
  const sum = short.reduce(
    (total, byte) => (((total & 1) << 7) + (total >> 1) + byte) & 0xff,
    0,
  );
  const parts = Math.ceil(name.length / 13);
  const places = [1, 3, 5, 7, 9, 14, 16, 18, 20, 22, 24, 28, 30];
  return Array.from({ length: parts }, (_, i) => {
    const number = parts - i;
    const entry = Buffer.alloc(32);
    entry.writeUInt8(number | (i === 0 ? 0x40 : 0), 0);
    entry.writeUInt8(0x0f, 11);
    entry.writeUInt8(sum, 13);
    const text = name.slice((number - 1) * 13, number * 13);
    for (const [index, at] of places.entries()) {
      const code =
        index < text.length
          ? text.charCodeAt(index)
          : index === text.length
            ? 0
            : 0xffff;
      entry.writeUInt16LE(code, at);
    }
    return entry;
  });
}
