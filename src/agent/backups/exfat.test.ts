import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findErrors, readExfat } from "./exfat.ts";

let folder = "";
let log: { mockRestore(): void };
beforeAll(() => {
  folder = mkdtempSync(join(tmpdir(), "exfat-"));
  log = spyOn(console, "error").mockImplementation(() => {});
});
afterAll(() => {
  rmSync(folder, { recursive: true });
  log.mockRestore();
});

/** The start of a disk. Bit 1 of the flags says that nobody has closed it. */
function disk(flags: number, kind = "EXFAT   ") {
  const start = Buffer.alloc(512);
  start.write(kind, 3, "latin1");
  start.writeUInt16LE(flags, 106);
  const file = join(folder, "disk");
  writeFileSync(file, start);
  return file;
}

test("only exFAT says that nobody has closed it", async () => {
  expect(await readExfat(disk(0))).toEqual({ isLeftOpen: false });
  expect(await readExfat(disk(4))).toEqual({ isLeftOpen: false });
  expect(await readExfat(disk(6))).toEqual({ isLeftOpen: true });
  expect(await readExfat(disk(2, "NTFS    "))).toBeUndefined();
  expect(await readExfat("/nowhere")).toBeUndefined();
});

test("any error counts, wherever it is, and the check only reads", async () => {
  const check = async (code: number, out: string, error = "") =>
    await findErrors("/dev/sda1", {
      async run(command) {
        expect(command).toEqual(["fsck.exfat", "-n", "/dev/sda1"]);
        return { code, out: `exfatprogs version : 1.2.8\n${out}`, error };
      },
    });
  const clean = "/dev/sda1: clean. directories 2, files 4\n";
  expect(await check(0, clean)).toBe("none");
  for (const path of ["/snakeden/home/data/1b/1b2c", "/Filme/a: b.mkv", "/"]) {
    const line = `ERROR: ${path}: cluster 0x12 is marked as free at 0x1000. Truncate (y/N)? n\n`;
    expect(await check(4, line)).toBe("errors");
    expect(await check(0, line + clean)).toBe("errors");
  }
  expect(await check(4, "")).toBe("errors");
  expect(await check(0, "", "failed to verify root directory.")).toBe("errors");
});

test("without the program, nobody knows", async () => {
  const missing = Object.assign(new Error("Not found"), { code: "ENOENT" });
  const run = async () => {
    throw missing;
  };
  expect(await findErrors("/dev/sda1", { run })).toBe("unknown");
});
