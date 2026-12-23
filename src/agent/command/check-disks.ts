import { Disks, unusable } from "../backups/disks.ts";
import { TargetProblem } from "../backups/restic.ts";
import { type PluggedIn, readPluggedIn, usable } from "../free-disks.ts";
import type { Run } from "../run.ts";
import type { Terminal } from "./apps.ts";
import { sizeWords } from "./table.ts";

/**
 * Looks whether the disks that are plugged in are good for backups, without writing to them. It needs no
 * den, so it also works on a computer where somebody only tries out the system.
 */
export async function checkDisks(options: {
  run: Run;
  terminal: Pick<Terminal, "out" | "error">;
  json: boolean;
  /** For what a check needs. */
  temporary: string;
  /** For tests. */
  links?: string;
}): Promise<number> {
  const { run, terminal, json, temporary, links } = options;
  const all = await readPluggedIn(run);
  const found = all.filter(({ isOfSystem }) => !isOfSystem);
  if (found.length === 0 && !json) {
    terminal.error("No disk is plugged in on USB.");
    return 1;
  }
  const disks = new Disks({
    ...{ run, places: "/run/snakeden/disk", temporary },
    ...(links && { links }),
  });
  /** Undefined when backups can go there. */
  async function problemOf(disk: PluggedIn): Promise<string | undefined> {
    const { uuid, name, format = "" } = disk;
    if (!uuid || !usable.includes(format)) return unusable(name).message;
    // One with many files takes minutes.
    if (!json && format === "exfat") terminal.error(`Checking "${name}"`);
    try {
      await disks.tryOut(uuid, name);
      return undefined;
    } catch (error) {
      if (!(error instanceof TargetProblem)) throw error;
      return error.message;
    }
  }
  const results = [];
  for (const disk of found) {
    const { uuid, name, sizeBytes } = disk;
    const problem = await problemOf(disk);
    const isGood = problem === undefined;
    results.push({
      ...{ ...(uuid && { uuid }), name, sizeBytes, isGood },
      ...(problem && { problem }),
    });
    if (json) continue;
    const words = `The disk "${name}" with ${sizeWords(sizeBytes)} is good for backups.`;
    terminal.out(problem ?? words);
  }
  if (json) terminal.out(JSON.stringify(results));
  return results.length > 0 && results.every(({ isGood }) => isGood) ? 0 : 1;
}
