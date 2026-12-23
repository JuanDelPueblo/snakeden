import { closeSync, fsyncSync, openSync, readSync, writeSync } from "node:fs";
import { sh } from "./test-lab.ts";

type Entry = {
  /** Where its record is on the disk. */
  at: number;
  cluster: number;
  bytes: number;
  isInOnePiece: boolean;
};

/** Reads and breaks what an exFAT knows about its files. Nothing may use the disk meanwhile. */
export class Exfat {
  private readonly device: string;
  private readonly tableAt: number;
  private readonly heapAt: number;
  private readonly clusterBytes: number;
  private readonly root: number;

  constructor(device: string) {
    this.device = device;
    const start = this.read(0, 512);
    const sector = 1 << start[108]!;
    this.tableAt = start.readUInt32LE(80) * sector;
    this.heapAt = start.readUInt32LE(88) * sector;
    this.root = start.readUInt32LE(96);
    this.clusterBytes = sector << start[109]!;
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

  /** Where the disk keeps what it knows about a folder, and where the next part of the top one is noted. */
  placesOf(folder: string): { records: number; top: number } {
    const { cluster } = this.find(folder);
    return {
      records: this.placeOf(cluster),
      top: this.tableAt + 4 * this.root,
    };
  }

  /** Damages the record of a file or a folder, as when only half of it was written. */
  breakRecord(path: string): void {
    const { at } = this.find(path);
    const [first = 0] = this.read(at + 2, 1);
    this.write(at + 2, Buffer.from([first ^ 0xff]));
  }

  /** Says that everything after the first part of the top folder is free. */
  giveAwayTop(): void {
    const next = this.next(this.root);
    if (next >= 0xffff_fff7) throw new Error("The top folder has one part.");
    this.free([next]);
  }

  /** Says that the space of a file is free, as when the list of free space wasn't written in time. */
  giveAway(path: string): void {
    this.free(this.clustersOf(this.find(path)));
  }

  private free(clusters: number[]): void {
    const bitmap = this.recordsIn(this.root, false).find(
      ({ record }) => record[0] === 0x81,
    )!;
    const top = this.placeOf(bitmap.record.readUInt32LE(20));
    for (const cluster of clusters) {
      const at = top + Math.floor((cluster - 2) / 8);
      const [bits = 0] = this.read(at, 1);
      this.write(at, Buffer.from([bits & ~(1 << ((cluster - 2) % 8))]));
    }
  }

  private find(path: string): Entry {
    let found: Entry | undefined;
    for (const wanted of path.split("/")) {
      const records = this.recordsIn(
        found?.cluster ?? this.root,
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
      const { record } = records[index + 1]!;
      found = {
        at: records[index]!.at,
        cluster: record.readUInt32LE(20),
        bytes: Number(record.readBigUInt64LE(24)),
        isInOnePiece: (record[1]! & 2) !== 0,
      };
    }
    return found!;
  }

  private recordsIn(cluster: number, isInOnePiece: boolean) {
    const records: { at: number; record: Buffer }[] = [];
    while (cluster >= 2 && cluster < 0xffff_fff7) {
      const at = this.placeOf(cluster);
      const all = this.read(at, this.clusterBytes);
      for (let i = 0; i < all.length; i += 32) {
        if (all[i] === 0) return records;
        records.push({ at: at + i, record: all.subarray(i, i + 32) });
      }
      cluster = isInOnePiece ? cluster + 1 : this.next(cluster);
    }
    return records;
  }

  private clustersOf({ cluster, bytes, isInOnePiece }: Entry): number[] {
    const count = Math.ceil(bytes / this.clusterBytes);
    const all = [cluster];
    while (all.length < count) {
      all.push(isInOnePiece ? all.at(-1)! + 1 : this.next(all.at(-1)!));
    }
    return all;
  }

  private next = (cluster: number) =>
    this.read(this.tableAt + 4 * cluster, 4).readUInt32LE(0);

  private placeOf = (cluster: number) =>
    this.heapAt + (cluster - 2) * this.clusterBytes;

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

  private write(at: number, content: Buffer): void {
    const file = openSync(this.device, "r+");
    try {
      writeSync(file, content, 0, content.length, at);
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
  }
}

/** Everything on a disk, also what no file has. */
export const hashOf = (device: string) => sh(["sha256sum", device]);
