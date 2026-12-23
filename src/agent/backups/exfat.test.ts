import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tidyExfat } from "./exfat.ts";

let folder = "";
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "exfat-"));
});
afterAll(() => rmSync(folder, { recursive: true }));

/** The start of a disk. Bit 1 of the flags says that nobody has closed it. */
function disk(flags: number, kind = "EXFAT   ") {
  const start = Buffer.alloc(512);
  start.write(kind, 3, "latin1");
  start.writeUInt16LE(flags, 106);
  const file = join(folder, "disk");
  writeFileSync(file, start);
  return file;
}

type Answer = { code: number; out?: string; error?: string } | Error;
async function tidy(device: string, ...answers: Answer[]) {
  const ways: string[] = [];
  const problem = await tidyExfat(device, {
    ...{ name: "Films", ownFolder: "snakeden/home" },
    async run([program, way = "", path]) {
      expect([program, path]).toEqual(["fsck.exfat", device]);
      ways.push(way);
      const answer = answers.shift()!;
      if (answer instanceof Error) throw answer;
      return { out: "", error: "", ...answer };
    },
  }).catch((error: Error) => error.message);
  return { ways, problem };
}

const errorAt = (path: string): Answer => ({
  code: 4,
  out: `exfatprogs version : 1.2.8\nERROR: ${path}: cluster 0x12 is marked as free at 0x1000. Truncate (y/N)? n\n`,
});

test("a disk that was closed, or has another file system, is left alone", async () => {
  const nothing = { ways: [], problem: undefined };
  expect(await tidy(disk(0))).toEqual(nothing);
  expect(await tidy(disk(4))).toEqual(nothing);
  expect(await tidy(disk(2, "NTFS    "))).toEqual(nothing);
  expect(await tidy("/nowhere")).toEqual(nothing);
});

test("without errors, only the note goes away", async () => {
  expect(await tidy(disk(2), { code: 0 }, { code: 0 })).toEqual({
    ...{ ways: ["-n", "-p"], problem: undefined },
  });
});

test("errors in the backups are repaired", async () => {
  const own = errorAt("/snakeden/home/data/1b/1b2c");
  expect(await tidy(disk(2), own, { code: 1 })).toEqual({
    ...{ ways: ["-n", "-p"], problem: undefined },
  });
  const other = errorAt("/snakeden/other/locks");
  expect(await tidy(disk(2), other, { code: 1 })).toMatchObject({
    ways: ["-n", "-p"],
  });
  const { ways, problem } = await tidy(disk(2), own, {
    ...{ code: 8, error: "failed to write bitmap" },
  });
  expect(ways).toEqual(["-n", "-p"]);
  expect(problem).toEndWith("The check says: failed to write bitmap");
});

test("errors anywhere else are never repaired", async () => {
  for (const path of ["/Filme/a: b.mkv", "/snakeden-old/data", "/"]) {
    const { ways, problem } = await tidy(disk(2), errorAt(path));
    expect(ways).toEqual(["-n"]);
    expect(problem).toContain("has errors outside of the backups");
    expect(problem).toContain("Repair it on a computer");
  }
  const { ways, problem } = await tidy(disk(2), {
    ...{ code: 4, error: "failed to verify root directory." },
  });
  expect(ways).toEqual(["-n"]);
  expect(problem).toContain("has errors outside of the backups. Repair");
});

test("a disk that can't be checked isn't used", async () => {
  const { ways, problem } = await tidy(disk(2), { code: 8 });
  expect(ways).toEqual(["-n"]);
  expect(problem).toContain("can't be repaired here");
});

test("without the program, Linux uses the disk as it is", async () => {
  const missing = Object.assign(new Error("Not found"), { code: "ENOENT" });
  expect(await tidy(disk(2), missing)).toEqual({
    ...{ ways: ["-n"], problem: undefined },
  });
});
