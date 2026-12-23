import { expect, test } from "bun:test";
import type { Disk, MachineBackups, Pool } from "@/core/types.ts";
import {
  completeContents,
  describeSafety,
  lastBackup,
  shareName,
  whoCanOpen,
} from "./words.ts";

const disk = (condition: Disk["condition"]): Disk => ({
  name: "sda",
  sizeBytes: 1,
  kind: "hdd",
  condition,
});

test.each([
  ["healthy", 1, [], "Survives one failed disk"],
  ["healthy", 2, [], "Survives two failed disks"],
  ["healthy", 0, [], "Loses data if a disk fails"],
  ["degraded", 1, [disk("failed")], "Survives one more failed disk"],
  ["degraded", 0, [disk("failed")], "Loses data if another disk fails"],
  ["failed", 0, [disk("failed")], undefined],
] as const)("a %s pool with %d spare: %#", (condition, count, disks, words) => {
  expect(
    describeSafety({ condition, toleratesFailures: count, disks: [...disks] }),
  ).toBe(words);
});

test("space that nothing explains is shown, but not a rounding error", () => {
  const pool = (bytes: number) =>
    ({
      usage: { usedBytes: 1000, totalBytes: 2000 },
      contents: [{ label: "Photos", bytes }],
    }) as Pool;
  expect(completeContents(pool(700))).toEqual([
    { label: "Photos", bytes: 700 },
    { label: "Everything else", bytes: 300 },
  ]);
  expect(completeContents(pool(995))).toHaveLength(1);
});

test("a share says what it's called and who can open it", () => {
  expect(shareName({ path: "/mnt/tank/projects" })).toBe("projects");
  expect(whoCanOpen({ clients: ["sam", "ada"], writers: ["ada", "sam"] })).toBe(
    "For sam and ada",
  );
  expect(whoCanOpen({ clients: ["sam"], writers: [] })).toBe(
    "For sam, read only",
  );
  const clients = ["sam", "kids", "ada", "tv"];
  expect(whoCanOpen({ clients, writers: ["sam", "ada"] })).toBe(
    "For sam and ada, read only for kids and tv",
  );
});

test("the last backup is that of the machine that is the furthest behind", () => {
  const machine = (...times: (string | undefined)[]) =>
    ({
      targets: times.map((goodAt) => ({ goodAt })),
    }) as MachineBackups;
  expect(lastBackup([machine("3", "2"), machine("1"), machine()])).toBe("1");
  expect(lastBackup([machine("3"), machine(undefined)])).toBeUndefined();
  expect(lastBackup([])).toBeUndefined();
});
