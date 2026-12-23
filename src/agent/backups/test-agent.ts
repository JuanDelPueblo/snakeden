import { run, type Run } from "../run.ts";
import { type BackupsOptions, createBackups } from "./backups.ts";
import { CopiedFolders } from "./test-lab.ts";
import type { BackupFiles } from "./types.ts";

/**
 * Backs up once in a process of its own, which kills itself at a moment: `[at, afterMs]` is the number of
 * the program that it was about to start, and how long that one could already work.
 */
type Order = Pick<
  BackupsOptions,
  "machine" | "keyFile" | "root" | "disks" | "diskLinks" | "machineFiles"
> & { files: BackupFiles; target: string; kill: [number, number] };

if (import.meta.main) {
  const order = JSON.parse(await Bun.stdin.text()) as Order;
  const { files, target, kill, ...options } = order;
  const [at, afterMs] = kill;
  let count = 0;
  const die = () => process.kill(process.pid, "SIGKILL");
  const dying: Run = async (command, more) => {
    if (++count !== at) return await run(command, more);
    console.log(command.slice(0, 24).join(" "));
    if (afterMs === 0) die();
    setTimeout(die, afterMs);
    return await run(command, more);
  };
  const nobody = () => {
    throw new Error("Nobody needs the engine for a backup.");
  };
  const backups = createBackups({
    ...options,
    ...{ run: dying, folders: new CopiedFolders() },
    engine: { list: nobody, deploy: nobody, undo: nobody },
    files: async () => files,
  });
  await backups.backUp(target);
  console.log("done");
}
