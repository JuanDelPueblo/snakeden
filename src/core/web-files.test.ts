import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { webVersion } from "./web-files.ts";

test("the version of the web app is the one in its page", async () => {
  const folder = await mkdtemp(join(tmpdir(), "snakeden-"));
  try {
    expect(await webVersion(folder)).toBeUndefined();
    await writeFile(
      join(folder, "index.html"),
      '<html data-version="1abc" lang="en">',
    );
    expect(await webVersion(folder)).toBe("1abc");
  } finally {
    await rm(folder, { recursive: true });
  }
});
