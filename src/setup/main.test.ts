import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hideSecrets } from "../core/log.ts";
import { howToChange, printable } from "./main.ts";
import { hideSaved } from "./secrets.ts";

test("text from outside can't control the terminal", () => {
  expect(printable("a\u001b[2Jb\u001b]52;c;eA==\u0007c\rde\n\tf")).toBe(
    "abcde\n\tf",
  );
});

test("a message that names a saved answer says how to change it", async () => {
  const folder = await mkdtemp(join(tmpdir(), "snakeden-main-"));
  const text = "Check SNAKEDEN_CLOUDFLARE_TOKEN.";
  try {
    expect(await howToChange(text, folder)).toBe("");
    await Bun.write(join(folder, "answers.env"), "SNAKEDEN_DOMAIN=example.com");
    expect(await howToChange(text, folder)).toContain(
      "write SNAKEDEN_CLOUDFLARE_TOKEN=VALUE into a file",
    );
    expect(await howToChange("SNAKEDEN_FOLDER is wrong.", folder)).toBe("");
    expect(await howToChange("Komodo doesn't answer.", folder)).toBe("");
  } finally {
    await rm(folder, { recursive: true });
  }
});

test("secrets from the .env of a part that was taken over stay hidden", async () => {
  const folder = await mkdtemp(join(tmpdir(), "snakeden-main-"));
  try {
    await Bun.write(
      join(folder, "secrets/komodo.compose.env"),
      `TZ=Europe/Berlin\nDB_PASSWORD="hunter2hunter2"\nexport API_TOKEN=abc123xyz\n`,
    );
    await hideSaved(folder);
    expect(hideSecrets("hunter2hunter2 abc123xyz Europe/Berlin")).toBe(
      "[hidden] [hidden] Europe/Berlin",
    );
  } finally {
    await rm(folder, { recursive: true });
  }
});
