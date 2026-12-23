import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  spyOn,
  test,
} from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../run.ts";
import { buildExfat, type Oddity } from "./build-exfat.ts";
import { checkExfat, type ExfatCheck } from "./exfat.ts";
import { Exfat, hashOf, number } from "./test-exfat.ts";
import { sh } from "./test-lab.ts";

// Disks in files, with the real programs and without a driver:
//
//   EXFAT_TEST=1 bun test src/agent/backups/odd-exfat.test.ts
//
// It needs exfatprogs. No disk of a real Windows or a camera is among them: they are made from the
// specification.
const canRun = process.env.EXFAT_TEST === "1";

const film = "in pieces 🐍.mkv";
const long = "partly.bin";
const one = "DCIM/100CANON/IMG_7.CR3";
const other = "DCIM/100CANON/IMG_9.CR3";
const folder = "DCIM/100CANON";
const last = 0xffff_ffff;

const startsAt = (part: number) => (record: Buffer) =>
  void record.writeUInt32LE(part, 52);
const hasSize = (bytes: number, valid?: number) => (record: Buffer) => {
  record.writeBigUInt64LE(BigInt(valid ?? bytes), 40);
  record.writeBigUInt64LE(BigInt(bytes), 56);
};

/** After these, something new could land on what is there, or already has. */
const damages: Record<string, (disk: Exfat) => void> = {
  "the list of free space counts as free": (disk) =>
    disk.free(disk.special("free space").part),
  "the table of letters counts as free": (disk) =>
    disk.free(disk.special("letters").part),
  "the top folder counts as free": (disk) => disk.free(disk.top),
  "the end of the top folder counts as free": (disk) => disk.giveAwayTop(),
  "a deep folder counts as free": (disk) => disk.free(disk.partsOf(folder)[0]!),
  "an empty folder counts as free": (disk) => disk.giveAway("DCIM/EOSMISC"),
  "the start of a file in one piece counts as free": (disk) =>
    disk.free(disk.partsOf(long)[0]!),
  "its end counts as free": (disk) => disk.free(disk.partsOf(long).at(-1)!),
  "the end of a file in pieces counts as free": (disk) =>
    disk.free(disk.partsOf(film).at(-1)!),
  "its middle counts as free": (disk) => disk.free(disk.partsOf(film)[1]!),
  "two files share a part": (disk) =>
    disk.changeRecord(other, startsAt(disk.partsOf(one)[0]!)),
  "a file and a folder share a part": (disk) =>
    disk.changeRecord(other, startsAt(disk.partsOf("DCIM/EOSMISC")[0]!)),
  "a file is in the top folder": (disk) =>
    disk.changeRecord(other, startsAt(disk.top)),
  "a file is in the list of free space": (disk) =>
    disk.changeRecord(other, startsAt(disk.special("free space").part)),
  "a file is in the table of letters": (disk) =>
    disk.changeRecord(other, startsAt(disk.special("letters").part)),
  "the list of free space is in the table of letters": (disk) =>
    disk.write(
      disk.special("free space").at + 20,
      number(disk.special("letters").part),
    ),
  "the list of free space is in a file": (disk) =>
    disk.moveFreeList(disk.partsOf(film)[0]!),
  "a file goes on in another one": (disk) =>
    disk.putAfter(disk.partsOf(film).at(-2)!, disk.partsOf(one)[0]!),
  "a file never ends": (disk) =>
    disk.putAfter(disk.partsOf(film).at(-1)!, disk.partsOf(film)[0]!),
  "a file ends too early": (disk) =>
    disk.putAfter(disk.partsOf(film)[1]!, last),
  "a file goes on nowhere": (disk) => disk.putAfter(disk.partsOf(film)[1]!, 0),
  "nobody knows that a file is in one piece": (disk) =>
    disk.changeRecord(long, (record) => (record[33] = 1)),
  "a file in pieces counts as one piece": (disk) =>
    disk.changeRecord(film, (record) => (record[33] = 3)),
  "a file has more content than space": (disk) =>
    disk.changeRecord(long, (record) => record.writeBigUInt64LE(1n << 40n, 40)),
  "a file grows over the next one": (disk) =>
    disk.changeRecord(one, hasSize(20 * disk.partBytes)),
  "a file in pieces is shorter than its pieces": (disk) =>
    disk.changeRecord(film, hasSize(10)),
  "a record is half written": (disk) => disk.breakRecord(one),
  "the table of letters is damaged": (disk) =>
    disk.write(disk.special("letters").at + 4, Buffer.from([1, 2, 3, 4])),
};
/** The space of these stays taken, so nothing new lands there. */
const leftBehind: Record<string, (disk: Exfat) => void> = {
  "a file in one piece is shorter than its space": (disk) =>
    disk.changeRecord(long, hasSize(10)),
  "a folder counts as a file": (disk) =>
    disk.changeRecord(folder, (record) => void record.writeUInt16LE(0x20, 4)),
};

const harmless: Oddity[] = [
  "empty file with a wrong flag",
  "name with a colon",
  "name with a control character",
  "record of TexFAT",
  "record of Windows CE",
  "addition without an owner",
];

describe.skipIf(!canRun)("exFAT of others", () => {
  setDefaultTimeout(60_000);
  let top = "";
  let log: { mockRestore(): void };
  beforeAll(() => {
    top = mkdtempSync(join(tmpdir(), "odd-exfat-"));
    log = spyOn(console, "error").mockImplementation(() => {});
  });
  afterAll(() => {
    log.mockRestore();
    rmSync(top, { recursive: true });
  });

  const disk = () => join(top, "disk");
  async function check(): Promise<ExfatCheck> {
    const before = hashOf(disk());
    const temporary = join(top, "tmp");
    const found = await checkExfat(disk(), { run, folder: temporary });
    expect(hashOf(disk())).toBe(before);
    expect(readdirSync(temporary)).toEqual([]);
    return found;
  }

  test.each([
    [{ partBytes: 4096 }],
    [{ partBytes: 32_768, hasLargeTop: true }],
    [{ hasLargeTop: true, hasBadParts: true, isLeftOpen: true }],
    [{ sectorBytes: 4096 }],
    [{ partBytes: 1024 * 1024, megabytes: 1024 }],
  ])("a healthy one is good: %j", async (options) => {
    buildExfat(disk(), options);
    expect(await check()).toBe("good");
  });

  test.each(harmless)("a %s is harmless", async (oddity) => {
    buildExfat(disk(), { oddities: [oddity] });
    expect(sh(["sh", "-c", 'fsck.exfat -n "$1"; true', "sh", disk()])) //
      .toContain("ERROR");
    expect(await check()).toBe("good");
  });

  test("a large table of letters counts as an error, because the program can't read it", async () => {
    buildExfat(disk(), { oddities: ["large table of letters"] });
    expect(await check()).toBe("errors");
  });

  for (const oddities of [[], harmless]) {
    const what = oddities.length > 0 ? "with all oddities" : "without oddities";
    describe(what, () => {
      beforeAll(() => {
        buildExfat(join(top, "base"), { hasLargeTop: true, oddities });
      });
      const damage = async (change: (disk: Exfat) => void) => {
        sh(["cp", "--sparse=always", join(top, "base"), disk()]);
        const before = hashOf(disk());
        change(new Exfat(disk()));
        expect(hashOf(disk())).not.toBe(before);
        return await check();
      };

      test("it is good", async () => {
        expect(await damage((one) => one.leaveOpen())).toBe("good");
      });
      test.each(Object.keys(damages))("an error: %s", async (name) => {
        expect(await damage(damages[name]!)).toBe("errors");
      });
      test("no danger, but newer programs find it: a folder ends in its middle", async () => {
        const found = await damage((disk) => disk.endFolderAt(other));
        expect(["good", "errors"]).toContain(found);
      });
      test.each(Object.keys(leftBehind))("no danger: %s", async (name) => {
        expect(await damage(leftBehind[name]!)).toBe("good");
      });
    });
  }
});
