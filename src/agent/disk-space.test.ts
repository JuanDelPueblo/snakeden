import { expect, test } from "bun:test";
import { isTight, readBtrfs, readSpace } from "./disk-space.ts";
import type { Run } from "./run.ts";

const MiB = 1024 ** 2;
const GiB = 1024 ** 3;

/** What btrfs-progs 6.6 prints. */
const usage = ({
  unallocated = 0,
  files = 40 * GiB,
  records = { kept: GiB, used: 300 * MiB },
}) => `Overall:
    Device size:\t\t        ${200 * GiB}
    Device allocated:\t\t    ${200 * GiB - unallocated}
    Device unallocated:\t\t  ${unallocated}
    Device missing:\t\t                 0
    Device slack:\t\t                 0
    Used:\t\t\t            171798691840
    Free (estimated):\t\t         ${files}\t(min: ${files / 2})
    Free (statfs, df):\t\t         ${files}
    Data ratio:\t\t\t              1.00
    Metadata ratio:\t\t              2.00
    Global reserve:\t\t           ${100 * MiB}\t(used: 0)
    Multiple profiles:\t\t                no

Data,single: Size:${198 * GiB}, Used:${158 * GiB} (79.80%)
   /dev/sda3\t   ${198 * GiB}

Metadata,DUP: Size:${records.kept}, Used:${records.used} (29.30%)
   /dev/sda3\t  ${2 * records.kept}

System,DUP: Size:8388608, Used:16384 (0.20%)
   /dev/sda3\t  16777216

Unallocated:
   /dev/sda3\t ${unallocated}
`;
const freeOf = (text: string) => {
  const { usedBytes, totalBytes } = readBtrfs(text)!;
  expect(totalBytes).toBe(200 * GiB);
  return totalBytes - usedBytes;
};

test("btrfs is as full as it says itself", () => {
  expect(freeOf(usage({}))).toBe(40 * GiB);
  // There is room for files, but none for their names. Linux still says 40 GiB.
  const records = { kept: GiB, used: GiB - 150 * MiB };
  expect(freeOf(usage({ records }))).toBe(50 * MiB);
  // It can still take some more from the rest of the disk.
  expect(freeOf(usage({ records, unallocated: 4 * GiB }))).toBe(40 * GiB);
  expect(readBtrfs("ERROR: not a btrfs filesystem")).toBeUndefined();
});

/** From two real disks of 1 and 4 GB with copies of each other, when nothing more could be written. */
const fullPair = `Overall:
    Device size:\t\t        5368709120
    Device allocated:\t\t        2145386496
    Device unallocated:\t\t        3223322624
    Device missing:\t\t                 0
    Device slack:\t\t                 0
    Used:\t\t\t        1593638912
    Free (estimated):\t\t        1611661312\t(min: 1611661312)
    Free (statfs, df):\t\t                 0
    Data ratio:\t\t\t              2.00
    Metadata ratio:\t\t              2.00
    Global reserve:\t\t           5767168\t(used: 0)
    Multiple profiles:\t\t                no

Data,RAID1: Size:795869184, Used:795869184 (100.00%)
   /dev/loop0\t 795869184
   /dev/loop2\t 795869184

Metadata,RAID1: Size:268435456, Used:933888 (0.35%)
   /dev/loop0\t 268435456
   /dev/loop2\t 268435456

System,RAID1: Size:8388608, Used:16384 (0.20%)
   /dev/loop0\t   8388608
   /dev/loop2\t   8388608

Unallocated:
   /dev/loop0\t   1048576
   /dev/loop2\t3222274048
`;

test("space that btrfs counts and can never use isn't free", async () => {
  const full = { usedBytes: 2684354560, totalBytes: 2684354560 };
  expect(readBtrfs(fullPair)).toEqual(full);
  expect(isTight(full)).toBe(true);
  // Also with an older btrfs that doesn't say what Linux thinks.
  const older = fullPair.replace(/.*statfs.*\n/, "");
  const run: Run = async ([program]) => ({
    ...{ code: 0, error: "" },
    out: program === "stat" ? "4096 655360 459416 0 btrfs\n" : older,
  });
  expect(await readSpace(run, "/x")).toEqual(full);
});

test("other file systems, and a btrfs that doesn't answer, are as full as Linux says", async () => {
  const asked: string[] = [];
  const runWith =
    (type: string, code: number): Run =>
    async (command) => {
      asked.push(command[0]!);
      return command[0] === "stat"
        ? { code: 0, out: `4096 100 40 30 ${type}\n`, error: "" }
        : { code, out: usage({}), error: "" };
    };
  const plain = { usedBytes: 60 * 4096, totalBytes: 90 * 4096 };
  expect(await readSpace(runWith("xfs", 0), "/x")).toEqual(plain);
  expect(asked).toEqual(["stat"]);
  expect(await readSpace(runWith("btrfs", 1), "/x")).toEqual(plain);
  // The smaller number counts.
  expect(await readSpace(runWith("btrfs", 0), "/x")).toEqual({
    ...{ usedBytes: 200 * GiB - 30 * 4096, totalBytes: 200 * GiB },
  });
});

test("cleaning begins before the den warns, and goes on for a bit", () => {
  const disk = (total: number, free: number) => ({
    ...{ usedBytes: (total - free) * 1e9, totalBytes: total * 1e9 },
  });
  // The den warns with less than a tenth and 50 GB.
  expect(isTight(disk(100, 11))).toBe(true);
  expect(isTight(disk(100, 13))).toBe(false);
  expect(isTight(disk(100, 13), true)).toBe(true);
  expect(isTight(disk(100, 16), true)).toBe(false);
  expect(isTight(disk(4000, 55))).toBe(true);
  expect(isTight(disk(4000, 100))).toBe(false);
});
