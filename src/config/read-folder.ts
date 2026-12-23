import { readdir } from "node:fs/promises";
import { join } from "node:path";
import type { Files } from "./files.ts";

/** Reads a folder on this computer. Links are left out, so nothing outside of the folder gets in. */
export async function readFolder(folder: string): Promise<Files> {
  const files = new Map<string, string>();
  const walk = async (path: string) => {
    for (const entry of await readdir(join(folder, path), {
      withFileTypes: true,
    })) {
      const inside = path === "" ? entry.name : `${path}/${entry.name}`;
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      if (entry.isDirectory()) await walk(inside);
      else if (entry.isFile()) {
        files.set(inside, await Bun.file(join(folder, inside)).text());
      }
    }
  };
  await walk("");
  return files;
}
