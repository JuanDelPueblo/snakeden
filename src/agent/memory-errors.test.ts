import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readMemoryErrors } from "./memory-errors.ts";

test("errors of all parts of the memory count, and memory that can't notice any says nothing", async () => {
  const folder = mkdtempSync(join(tmpdir(), "snakeden-memory-"));
  expect(await readMemoryErrors(join(folder, "none"))).toBeUndefined();
  mkdirSync(join(folder, "power"));
  expect(await readMemoryErrors(folder)).toBeUndefined();
  for (const [name, count] of [
    ["mc0", "0\n"],
    ["mc1", "3\n"],
  ] as const) {
    mkdirSync(join(folder, name));
    writeFileSync(join(folder, name, "ue_count"), count);
  }
  expect(await readMemoryErrors(folder)).toBe(3);
  rmSync(folder, { recursive: true });
});
