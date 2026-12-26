import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkExfat } from "./exfat.ts";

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

type Answer = { code: number; out: string; error: string };
const healthy: Record<string, (path: string) => Answer> = {
  exfat2img: () => said("3 files found, 1 directories dumped, 9 kbytes\n"),
  before: () => sum("a"),
  "fsck.exfat": (path) => said(`${path}: clean. directories 2, files 4\n`),
  after: () => sum("a"),
};
const said = (out: string, change: Partial<Answer> = {}): Answer => ({
  ...{ code: 0, out: `exfatprogs version : 1.2.8\n${out}`, error: "" },
  ...change,
});
const sum = (digit: string): Answer => ({
  ...{ code: 0, out: `${digit.repeat(64)}  -\n`, error: "" },
});

let device = "";
let answers: typeof healthy;
beforeEach(() => {
  answers = { ...healthy };
  device = join(folder, "disk");
  const start = Buffer.alloc(1024);
  start[108] = 9;
  start.writeBigUInt64LE(8192n, 72);
  start.writeUInt32LE(4096, 88);
  start.writeUInt32LE(10_000, 92);
  // Somebody has pulled it out.
  start.writeUInt16LE(2, 106);
  writeFileSync(device, start);
});

async function check(change: Partial<typeof healthy> = {}) {
  const temporary = join(folder, "tmp");
  let sums = 0;
  const before = readFileSync(device);
  const found = await checkExfat(device, {
    folder: temporary,
    async run([program = "", ...words]) {
      const copy = program === "exfat2img" ? words[1]! : words.at(-1)!;
      expect(copy).toStartWith(temporary);
      if (program === "exfat2img") {
        expect(words).toEqual(["--output", copy, device]);
        writeFileSync(copy, before);
      } else {
        // The copy was as if somebody had closed the disk.
        expect(readFileSync(copy).readUInt16LE(106)).toBe(0);
      }
      const name =
        program === "bash" ? (sums++ === 0 ? "before" : "after") : program;
      return { ...answers, ...change }[name]!(copy);
    },
  });
  expect(readdirSync(temporary)).toEqual([]);
  expect(readFileSync(device)).toEqual(before);
  return found;
}

test("a disk is good when a repair of a copy would change nothing", async () => {
  expect(await check()).toBe("good");
});

test("a difference is an error, whatever the program says", async () => {
  expect(await check({ after: () => sum("b") })).toBe("errors");
});

test("whatever a program doesn't like is an error", async () => {
  const wrong: [string, Answer][] = [
    ["exfat2img", said("", { code: 1 })],
    ["exfat2img", said("", { error: "failed to read 512 bytes at 4096" })],
    ["before", said("", { code: 1 })],
    ["before", said("")],
    ["after", said("", { error: "failed to read 512 bytes at 4096" })],
    ["fsck.exfat", said("copy: clean. files 4\n", { code: 1 })],
    ["fsck.exfat", said("")],
    ["fsck.exfat", said("ERROR: /a: clean. Fix (y/N)? n\n: clean. files 4")],
    [
      "fsck.exfat",
      said("copy: clean. files 4\ncopy: files corrupted 0, files fixed 2\n"),
    ],
  ];
  for (const [name, answer] of wrong) {
    expect(await check({ [name]: () => answer })).toBe("errors");
  }
});

test("a disk that is gone before the check starts is not missing programs", async () => {
  rmSync(device);
  let called = false;
  const temporary = join(folder, "tmp");
  const found = await checkExfat(device, {
    folder: temporary,
    async run() {
      called = true;
      return { code: 0, out: "", error: "" };
    },
  });
  expect(found).toBe("gone");
  expect(called).toBe(false);
  expect(readdirSync(temporary)).toEqual([]);
});

test("without the programs or without room, nobody knows", async () => {
  const missing = () => {
    throw Object.assign(new Error("Not found"), { code: "ENOENT" });
  };
  expect(await check({ exfat2img: missing })).toBe("no programs");
  const full = () => said("", { code: 1, error: "failed to write 512 bytes" });
  expect(await check({ exfat2img: full })).toBe("no room");
  const start = readFileSync(device);
  start.writeUInt32LE(4_000_000_000, 88);
  start[108] = 12;
  writeFileSync(device, start);
  expect(await check()).toBe("no room");
  start[108] = 40;
  writeFileSync(device, start);
  expect(await check()).toBe("errors");
});
