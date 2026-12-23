import { readdirSync, readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import type { Run } from "../run.ts";

/** In the environment of every program that the engine starts. */
const name = "SNAKEDEN_APPS";
export const markOf = (root: string) => `${name}=${root}`;

export const withMark =
  (run: Run, root: string): Run =>
  (command, options) =>
    run(command, {
      ...options,
      environment: { ...options?.environment, [name]: root },
    });

/**
 * Ends the programs of an engine that was killed. Compose, for example, would go on to start containers
 * while this one takes the change back.
 */
export async function endLeftovers(root: string): Promise<void> {
  const mark = Buffer.from(`${markOf(root)}\0`);
  const find = () =>
    readdirSync("/proc")
      .filter((entry) => /^\d+$/.test(entry) && Number(entry) !== process.pid)
      .filter((entry) => {
        try {
          return readFileSync(`/proc/${entry}/environ`).includes(mark);
        } catch {
          // It has just ended.
          return false;
        }
      })
      .map(Number);
  const deadline = Date.now() + 10_000;
  for (let found = find(); found.length > 0; found = find()) {
    if (Date.now() > deadline) {
      throw new Error(`These processes don't end: ${found.join(", ")}`);
    }
    for (const pid of found) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // It has just ended.
      }
    }
    await sleep(50);
  }
}
