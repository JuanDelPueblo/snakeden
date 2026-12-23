import { closeSync, fsyncSync, openSync, readSync, writeSync } from "node:fs";
import { sh } from "./test-lab.ts";

type Entry = {
  /** Where its record is on the disk. */
  at: number;
  /** How long that is. */
  recordBytes: number;
  part: number;
  bytes: number;
  isInOnePiece: boolean;
};
/** Bigger numbers in the table are no parts. */
const lastPart = 0xffff_fff6;

/** Reads and breaks what an exFAT knows about its files. Nothing may use the disk meanwhile. */
export class Exfat {
  readonly partBytes: number;
  /** The first part of the top folder. */
  readonly top: number;
  private readonly device: string;
  private readonly tableAt: number;
  private readonly filesAt: number;
  private readonly count: number;

  constructor(device: string) {
    this.device = device;
    const start = this.read(0, 512);
    const sector = 1 << start[108]!;
    this.tableAt = start.readUInt32LE(80) * sector;
    this.filesAt = start.readUInt32LE(88) * sector;
    this.count = start.readUInt32LE(92);
    this.top = start.readUInt32LE(96);
    this.partBytes = sector << start[109]!;
  }

  /** Whether it has a note that nobody has closed it. */
  get isLeftOpen(): boolean {
    return (this.read(0, 512).readUInt16LE(106) & 2) !== 0;
  }

  /** Puts that note there or takes it away. Nothing else changes. */
  leaveOpen(isOpen = true): void {
    const flags = this.read(0, 512).readUInt16LE(106);
    const next = Buffer.alloc(2);
    next.writeUInt16LE(isOpen ? flags | 2 : flags & ~2);
    this.write(106, next);
  }

  /** The records of the list of free space and of the table of capital letters, and where they begin. */
  special(kind: "free space" | "letters"): { at: number; part: number } {
    const type = kind === "letters" ? 0x82 : 0x81;
    const { at, record } = this.recordsIn(this.top, false).find(
      ({ record }) => record[0] === type,
    )!;
    return { at, part: record.readUInt32LE(20) };
  }

  /** Where the disk keeps what it knows about a folder, and where the next part of the top one is noted. */
  placesOf(folder: string): { records: number; top: number } {
    const { part } = this.find(folder);
    return {
      records: this.placeOf(part),
      top: this.tableAt + 4 * this.top,
    };
  }

  /** Damages the record of a file or a folder, as when only half of it was written. */
  breakRecord(path: string): void {
    const { at } = this.find(path);
    const [first = 0] = this.read(at + 2, 1);
    this.write(at + 2, Buffer.from([first ^ 0xff]));
  }

  /** Changes a record in a way that is still valid by itself. */
  changeRecord(path: string, change: (record: Buffer) => void): void {
    const { at, recordBytes } = this.find(path);
    const record = this.read(at, recordBytes);
    change(record);
    let sum = 0;
    for (const [i, byte] of record.entries()) {
      if (i === 2 || i === 3) continue;
      sum = (((sum << 15) | (sum >>> 1)) + byte) & 0xffff;
    }
    record.writeUInt16LE(sum, 2);
    this.write(at, record);
  }

  /** Ends the folder of a file with it, although there are more. */
  endFolderAt(path: string): void {
    this.write(this.find(path).at, Buffer.alloc(1));
  }

  /** Says that the space of a file is free, as when the list of free space wasn't written in time. */
  giveAway(path: string): void {
    this.free(...this.partsOf(path));
  }

  /** Says that everything after the first part of the top folder is free. */
  giveAwayTop(): void {
    const next = this.after(this.top);
    if (next > lastPart) throw new Error("The top folder has one part.");
    this.free(next);
  }

  free(...parts: number[]): void {
    const top = this.placeOf(this.special("free space").part);
    for (const part of parts) {
      const at = top + Math.floor((part - 2) / 8);
      const [bits = 0] = this.read(at, 1);
      this.write(at, Buffer.from([bits & ~(1 << ((part - 2) % 8))]));
    }
  }

  partsOf(path: string): number[] {
    const { part, bytes, isInOnePiece } = this.find(path);
    const all = [part];
    while (all.length < Math.ceil(bytes / this.partBytes)) {
      const last = all.at(-1)!;
      all.push(isInOnePiece ? last + 1 : this.after(last));
    }
    return all;
  }

  /** Which part comes after another one, says the table. */
  after = (part: number) =>
    this.read(this.tableAt + 4 * part, 4).readUInt32LE(0);

  putAfter(part: number, next: number): void {
    this.write(this.tableAt + 4 * part, number(next));
  }

  /** Copies the list of free space over something, and says that it's there. */
  moveFreeList(part: number): void {
    const { at, part: old } = this.special("free space");
    const list = this.read(this.placeOf(old), Math.ceil(this.count / 8));
    this.write(this.placeOf(part), list);
    this.write(at + 20, number(part));
  }

  write(at: number, content: Buffer): void {
    const file = openSync(this.device, "r+");
    try {
      writeSync(file, content, 0, content.length, at);
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
  }

  private find(path: string): Entry {
    let found: Entry | undefined;
    for (const wanted of path.split("/")) {
      const records = this.recordsIn(
        found?.part ?? this.top,
        found?.isInOnePiece ?? false,
      );
      const index = records.findIndex(({ record }, i) => {
        if (record[0] !== 0x85) return false;
        const count = record[1]!;
        const length = records[i + 1]!.record[3]!;
        const name = Buffer.concat(
          records
            .slice(i + 2, i + 1 + count)
            .map(({ record }) => record.subarray(2)),
        );
        return name.toString("utf16le", 0, length * 2) === wanted;
      });
      if (index < 0) throw new Error(`${path} isn't on ${this.device}.`);
      const { at, record: first } = records[index]!;
      const { record } = records[index + 1]!;
      found = {
        ...{ at, recordBytes: 32 * (first[1]! + 1) },
        part: record.readUInt32LE(20),
        bytes: Number(record.readBigUInt64LE(24)),
        isInOnePiece: (record[1]! & 2) !== 0,
      };
    }
    return found!;
  }

  private recordsIn(part: number, isInOnePiece: boolean) {
    const records: { at: number; record: Buffer }[] = [];
    while (part >= 2 && part <= lastPart) {
      const at = this.placeOf(part);
      const all = this.read(at, this.partBytes);
      for (let i = 0; i < all.length; i += 32) {
        if (all[i] === 0) return records;
        records.push({ at: at + i, record: all.subarray(i, i + 32) });
      }
      part = isInOnePiece ? part + 1 : this.after(part);
    }
    return records;
  }

  private placeOf = (part: number) =>
    this.filesAt + (part - 2) * this.partBytes;

  private read(at: number, size: number): Buffer {
    const file = openSync(this.device, "r");
    try {
      const part = Buffer.alloc(size);
      readSync(file, part, 0, size, at);
      return part;
    } finally {
      closeSync(file);
    }
  }
}

/** As exFAT writes one. */
export function number(value: number): Buffer {
  const four = Buffer.alloc(4);
  four.writeUInt32LE(value);
  return four;
}

/** Everything on a disk, also what no file has. */
export const hashOf = (device: string) => sh(["sha256sum", device]);
