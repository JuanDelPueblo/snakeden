import { Disks } from "../backups/disks.ts";
import { TargetProblem } from "../backups/restic.ts";
import { readFreeDisks } from "../free-disks.ts";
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
  const found = await readFreeDisks(run);
  if (found.length === 0 && !json) {
    terminal.error("No disk with exFAT, ext4 or XFS is plugged in on USB.");
    return 1;
  }
  const disks = new Disks({
    ...{ run, places: "/run/snakeden/disk", temporary },
    ...(links && { links }),
  });
  const results = [];
  for (const { uuid, name, sizeBytes } of found) {
    if (!json) terminal.error(`Checking "${name}", ${sizeWords(sizeBytes)}`);
    let problem: string | undefined;
    try {
      await disks.tryOut(uuid, name);
    } catch (error) {
      if (!(error instanceof TargetProblem)) throw error;
      problem = error.message;
    }
    results.push({ uuid, name, isGood: !problem, ...(problem && { problem }) });
    if (!json) terminal.out(problem ?? `"${name}" is good for backups.`);
  }
  if (json) terminal.out(JSON.stringify(results));
  return results.length > 0 && results.every(({ isGood }) => isGood) ? 0 : 1;
}
