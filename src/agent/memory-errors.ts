import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * How many errors the memory has had since the start that it couldn't correct. Only memory with ECC
 * notices them, so nobody knows it on most machines.
 */
export async function readMemoryErrors(
  folder = "/sys/devices/system/edac/mc",
): Promise<number | undefined> {
  const names = await readdir(folder).catch(() => []);
  const counts = await Promise.all(
    names
      .filter((name) => /^mc\d+$/.test(name))
      .map(async (name) =>
        Number(await readFile(join(folder, name, "ue_count"), "utf8")),
      ),
  );
  return counts.length === 0
    ? undefined
    : counts.reduce((sum, count) => sum + (count || 0), 0);
}
