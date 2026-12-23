import {
  closeSync,
  ftruncateSync,
  openSync,
  readFileSync,
  rmSync,
  writeSync,
} from "node:fs";
import { sh } from "./test-lab.ts";

/** What some systems leave on healthy disks, and what a repair would change. */
export type Oddity =
  | "empty file with a wrong flag"
  | "name with a colon"
  | "name with a control character"
  | "record of TexFAT"
  | "record of Windows CE"
  | "addition without an owner"
  | "large table of letters";

/** Counts bytes as exFAT does it for a record or a name, in 16 bits. */
function sum16(bytes: Uint8Array, skipped: number[] = []): number {
  let sum = 0;
  for (const [i, byte] of bytes.entries()) {
    if (skipped.includes(i)) continue;
    sum = (((sum << 15) | (sum >>> 1)) + byte) & 0xffff;
  }
  return sum;
}
/** The same for longer things, in 32 bits. */
function sum32(bytes: Uint8Array, skipped: number[] = []): number {
  let sum = 0;
  for (const [i, byte] of bytes.entries()) {
    if (skipped.includes(i)) continue;
    sum = (((sum << 31) | (sum >>> 1)) + byte) >>> 0;
  }
  return sum;
}

/** The usual table of capital letters, from a disk that the real program makes. */
function usualLetters(file: string): Buffer {
  sh(["truncate", "--size", "16M", file]);
  sh(["mkfs.exfat", "-q", file]);
  const disk = readFileSync(file);
  rmSync(file);
  const sector = 1 << disk[108]!;
  const part = sector << disk[109]!;
  const filesAt = disk.readUInt32LE(88) * sector;
  const placeOf = (one: number) => filesAt + (one - 2) * part;
  for (let at = placeOf(disk.readUInt32LE(96)); ; at += 32) {
    if (disk[at] !== 0x82) continue;
    const start = placeOf(disk.readUInt32LE(at + 20));
    return disk.subarray(start, start + disk.readUInt32LE(at + 24));
  }
}

/** All 65,536 letters in a table that leaves out those that stay the same. */
function lettersIn(table: Buffer): Uint16Array {
  const letters = Uint16Array.from({ length: 65_536 }, (_, i) => i);
  let letter = 0;
  for (let at = 0; at < table.length; at += 2) {
    const value = table.readUInt16LE(at);
    if (value === 0xffff && at + 2 < table.length) {
      at += 2;
      letter += table.readUInt16LE(at);
    } else letters[letter++] = value;
  }
  return letters;
}

/**
 * Makes an exFAT without a driver, from the specification, with what Windows, macOS and cameras leave on
 * their disks: files in pieces and in one piece, deleted ones, additions of vendors, and odd names.
 */
export function buildExfat(
  file: string,
  options: {
    megabytes?: number;
    partBytes?: number;
    sectorBytes?: number;
    label?: string;
    /** So many files that the top folder has more than one part. */
    hasLargeTop?: boolean;
    hasBadParts?: boolean;
    isLeftOpen?: boolean;
    oddities?: Oddity[];
  } = {},
): void {
  const { megabytes = 512, partBytes = 131_072, sectorBytes = 512 } = options;
  const { label = "FILME ÄÖ", oddities = [] } = options;
  const has = (one: Oddity) => oddities.includes(one);
  let letters = usualLetters(file);
  const capitals = lettersIn(letters);
  if (has("large table of letters")) {
    letters = Buffer.from(capitals.buffer);
  }

  const bytes = megabytes * 1024 * 1024;
  const parts = Math.floor((bytes - 32 * 1024 * 1024) / partBytes);
  // The start is there twice, with 12 sectors each.
  const tableAt = Math.max(24, Math.ceil(65_536 / sectorBytes));
  const tableSectors = Math.ceil(((parts + 2) * 4) / sectorBytes);
  const filesAt =
    Math.ceil(((tableAt + tableSectors) * sectorBytes) / partBytes) * partBytes;
  const disk = openSync(file, "w+");
  ftruncateSync(disk, bytes);
  const write = (at: number, content: Uint8Array) =>
    writeSync(disk, content, 0, content.length, at);

  const table = Buffer.alloc((parts + 2) * 4);
  table.writeUInt32LE(0xffff_fff8, 0);
  table.writeUInt32LE(0xffff_ffff, 4);
  const used = new Set<number>();
  let next = 2;
  const chain = (all: number[]) => {
    for (const [i, one] of all.entries()) {
      table.writeUInt32LE(all[i + 1] ?? 0xffff_ffff, one * 4);
    }
  };
  const take = (count: number, { isChained = true, gap = 0 } = {}) => {
    const all = Array.from({ length: count }, () => {
      next += gap;
      used.add(next);
      return next++;
    });
    if (isChained) chain(all);
    return all;
  };
  const put = (all: number[], content: Buffer) => {
    for (const [i, one] of all.entries()) {
      const part = content.subarray(i * partBytes, (i + 1) * partBytes);
      if (part.length > 0) write(filesAt + (one - 2) * partBytes, part);
    }
  };
  const count = (size: number) => Math.ceil(size / partBytes);

  const listBytes = Math.ceil(parts / 8);
  const listParts = take(count(listBytes));
  const letterParts = take(count(letters.length));
  const top = take(options.hasLargeTop ? 2 : 1);

  type Place = { part: number; bytes: number; flags: number; valid?: number };
  const nowhere: Place = { part: 0, bytes: 0, flags: 1 };
  /** The record of a file or a folder. */
  function record(
    name: string,
    kind: number,
    place: Place,
    extra: Buffer = Buffer.alloc(0),
  ): Buffer {
    const text = Buffer.from(name, "utf16le");
    const lines = Math.ceil(text.length / 30);
    const all = Buffer.alloc(64 + 32 * lines + extra.length);
    all[0] = 0x85;
    all[1] = all.length / 32 - 1;
    all.writeUInt16LE(kind, 4);
    for (const at of [8, 12, 16]) all.writeUInt32LE(0x5a2f_6d3c, at);
    all[32] = 0xc0;
    all[33] = place.flags;
    all[35] = text.length / 2;
    const upper = Buffer.alloc(text.length);
    for (let i = 0; i < text.length; i += 2) {
      upper.writeUInt16LE(capitals[text.readUInt16LE(i)]!, i);
    }
    all.writeUInt16LE(sum16(upper), 36);
    all.writeBigUInt64LE(BigInt(place.valid ?? place.bytes), 40);
    all.writeUInt32LE(place.part, 52);
    all.writeBigUInt64LE(BigInt(place.bytes), 56);
    for (let i = 0; i < lines; i++) {
      all[64 + 32 * i] = 0xc1;
      text.copy(all, 66 + 32 * i, 30 * i, 30 * i + 30);
    }
    extra.copy(all, 64 + 32 * lines);
    all.writeUInt16LE(sum16(all, [2, 3]), 2);
    return all;
  }
  function add(
    name: string,
    content: Buffer | string,
    more: {
      kind?: number;
      inPieces?: boolean;
      bytes?: number;
      extra?: Buffer;
    } = {},
  ): Buffer {
    const { kind = 0x20, inPieces = false, extra } = more;
    const data = Buffer.from(content as Buffer);
    const size = more.bytes ?? data.length;
    if (size === 0) return record(name, kind, nowhere, extra);
    const all = take(count(size), {
      isChained: inPieces,
      gap: inPieces ? 1 : 0,
    });
    put(all, data);
    const flags = inPieces ? 1 : 3;
    const place = { part: all[0]!, bytes: size, flags, valid: data.length };
    return record(name, kind, place, extra);
  }
  function folder(
    name: string,
    records: Buffer[],
    { kind = 0x10, isChained = false } = {},
  ): Buffer {
    const content = Buffer.concat(records);
    const all = take(Math.max(1, count(content.length)), { isChained });
    put(all, content);
    const size = all.length * partBytes;
    const flags = isChained ? 1 : 3;
    return record(name, kind, { part: all[0]!, bytes: size, flags });
  }
  const single = (type: number, change: (one: Buffer) => void = () => {}) => {
    const one = Buffer.alloc(32);
    one[0] = type;
    change(one);
    return one;
  };
  const deleted = Buffer.concat([
    single(0x05, (one) => (one[1] = 2)),
    single(0x40),
    single(0x41),
  ]);
  const listed = (type: number, all: number[], size: number, sum = 0) =>
    single(type, (one) => {
      one.writeUInt32LE(sum, 4);
      one.writeUInt32LE(all[0]!, 20);
      one.writeBigUInt64LE(BigInt(size), 24);
    });

  const records: Buffer[] = [
    single(0x83, (one) => {
      one[1] = label.length;
      one.write(label, 2, "utf16le");
    }),
    listed(0x81, listParts, listBytes),
    listed(0x82, letterParts, letters.length, sum32(letters)),
  ];
  if (has("record of TexFAT")) records.push(single(0xa1));
  if (has("record of Windows CE")) records.push(single(0xe2));
  const hidden = { kind: 0x26 };
  records.push(
    folder(
      "System Volume Information",
      [
        add("WPSettings.dat", Buffer.alloc(12, 12), hidden),
        add("IndexerVolumeGuid", Buffer.alloc(76, 1), hidden),
      ],
      { kind: 0x16 },
    ),
    folder(
      "$RECYCLE.BIN",
      [deleted, add("desktop.ini", "[.ShellClassInfo]\r\n", hidden)],
      { kind: 0x16 },
    ),
    deleted,
    add("in pieces 🐍.mkv", Buffer.alloc(4 * partBytes, "film"), {
      inPieces: true,
    }),
    add("Größe.txt", "12345"),
    add("empty.txt", ""),
    add("partly.bin", Buffer.alloc(100, "a"), { bytes: 3 * partBytes + 7 }),
    folder(".Spotlight-V100", [folder("Store-V2", [])], { kind: 0x12 }),
    add("._Urlaub.mkv", Buffer.alloc(4096), { kind: 0x22 }),
    folder("DCIM", [
      folder(
        "100CANON",
        Array.from({ length: 100 }, (_, i) =>
          add(`IMG_${i}.CR3`, Buffer.alloc(partBytes + 9, "raw")),
        ),
        { isChained: true },
      ),
      folder("EOSMISC", []),
    ]),
    add("x".repeat(255), "1"),
    add("u\u0308ber (macOS).txt", "2"),
    add(
      "with an addition.mp4",
      "3",
      // A vendor has put something of its own there, once in the record and once in a part of the disk.
      {
        extra: Buffer.concat([
          single(0xe0, (one) => one.fill(7, 2)),
          single(0xe1, (one) => {
            one[1] = 3;
            one.fill(8, 2, 18);
            one.writeUInt32LE(take(1)[0]!, 20);
            one.writeBigUInt64LE(1000n, 24);
          }),
        ]),
      },
    ),
  );
  if (has("empty file with a wrong flag")) {
    records.push(record("from an old driver", 0x20, { ...nowhere, flags: 3 }));
  }
  if (has("name with a colon")) records.push(add("12:30.txt", "4"));
  if (has("name with a control character")) records.push(add("Icon\r", ""));
  if (has("addition without an owner")) {
    records.push(add("no owner.mp4", "5", { extra: single(0xe0) }));
  }
  if (options.hasLargeTop) {
    let size = Buffer.concat(records).length;
    for (let i = 0; size < partBytes + 20_000; i++) {
      const one = add(`IMG_R${i}.jpg`, "");
      size += one.length;
      records.push(one);
    }
  }
  put(top, Buffer.concat(records));

  if (options.hasBadParts) {
    for (const one of [parts - 5, parts - 9]) {
      table.writeUInt32LE(0xffff_fff7, one * 4);
      used.add(one);
    }
  }
  const list = Buffer.alloc(listBytes);
  for (const one of used) list[(one - 2) >> 3]! |= 1 << ((one - 2) % 8);
  put(listParts, list);
  put(letterParts, letters);
  write(tableAt * sectorBytes, table);

  const start = Buffer.alloc(sectorBytes);
  start.write("\xeb\x76\x90EXFAT   ", 0, "latin1");
  start.writeBigUInt64LE(BigInt(bytes / sectorBytes), 72);
  start.writeUInt32LE(tableAt, 80);
  start.writeUInt32LE(tableSectors, 84);
  start.writeUInt32LE(filesAt / sectorBytes, 88);
  start.writeUInt32LE(parts, 92);
  start.writeUInt32LE(top[0]!, 96);
  start.writeUInt32LE(0x7e1a_0c55, 100);
  start.writeUInt16LE(0x100, 104);
  start.writeUInt16LE(options.isLeftOpen ? 2 : 0, 106);
  start[108] = Math.log2(sectorBytes);
  start[109] = Math.log2(partBytes / sectorBytes);
  start[110] = 1;
  start[111] = 0x80;
  start[112] = Math.floor((used.size * 100) / parts);
  start.writeUInt16LE(0xaa55, 510);
  const sectors = [start];
  for (let i = 1; i < 11; i++) {
    const one = Buffer.alloc(sectorBytes);
    if (i < 9) one.writeUInt32LE(0xaa55_0000, sectorBytes - 4);
    sectors.push(one);
  }
  const sums = Buffer.alloc(sectorBytes);
  const sum = sum32(Buffer.concat(sectors), [106, 107, 112]);
  for (let i = 0; i < sectorBytes; i += 4) sums.writeUInt32LE(sum, i);
  const region = Buffer.concat([...sectors, sums]);
  write(0, region);
  write(region.length, region);
  closeSync(disk);
}
