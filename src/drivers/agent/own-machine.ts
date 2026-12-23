import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ownMachineFile, parseOwnMachine } from "../../agent/note-for-den.ts";
import { logError } from "../../core/log.ts";
import type { MachineStore } from "./store.ts";

/**
 * Lets the machine in that this den runs on. Nobody can paste a command for it, because the den isn't
 * there yet while that machine is set up. So `snakeden setup` leaves a note in the data folder of the
 * den. Whoever can write there has the key and the database of the den anyway.
 */
export function admitOwnMachine(
  folder: string,
  store: Pick<MachineStore, "admit">,
  now: number,
): void {
  const path = join(folder, ownMachineFile);
  if (!existsSync(path)) return;
  try {
    const { id, name, publicKey } = parseOwnMachine(
      JSON.parse(readFileSync(path, "utf8")),
    );
    store.admit({ id, name, agentKey: publicKey }, now);
  } catch (error) {
    logError(`Couldn't let in the machine that ${ownMachineFile} names`, error);
  }
  // Read once. A den that stops before this line does the same again.
  rmSync(path, { force: true });
}
