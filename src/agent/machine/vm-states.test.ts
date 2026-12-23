import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { copyDifferences } from "./vm-states.ts";

test("only what differs is written, over many pieces and to the last byte", async () => {
  const folder = mkdtempSync(join(tmpdir(), "states-"));
  try {
    const [from, to] = [join(folder, "from"), join(folder, "to")];
    const size = 9 * 2 ** 20 + 777;
    const old = Buffer.from(new Uint8Array(size).map((_, i) => i % 251));
    const now = Buffer.from(old);
    // At the start, across the edge of two pieces, across two chunks, and at the end.
    for (const at of [0, 65_530, 4 * 2 ** 20 - 3, size - 1]) {
      now.fill(0xff, at, Math.min(at + 10, size));
    }
    // The disk has grown since then, and is empty again there.
    const grown = Buffer.concat([now, Buffer.alloc(100_000, 1)]);
    writeFileSync(from, old);
    writeFileSync(to, grown);
    await copyDifferences(from, to);
    const after = readFileSync(to);
    expect(after.length).toBe(grown.length);
    expect(after.subarray(0, size).equals(old)).toBe(true);
    expect(after.subarray(size).every((byte) => byte === 0)).toBe(true);
  } finally {
    rmSync(folder, { recursive: true });
  }
});
