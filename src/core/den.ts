import type { Database } from "bun:sqlite";
import type { Driver } from "./drivers.ts";
import { logError } from "./log.ts";
import { Operations } from "./operations.ts";
import { LiveState } from "./state.ts";
import type { Machine } from "./types.ts";

/** What a feature's API works with. */
export type Den = { state: LiveState; operations: Operations };

export function startDen(
  options: {
    machines: Pick<Machine, "id" | "name">[];
    drivers: Driver[];
    database: Database;
  },
  signal: AbortSignal,
): Den {
  const state = new LiveState(options.machines, options.drivers);
  const operations = new Operations(options.database, state);
  for (const driver of options.drivers) void keepRunning(driver, state, signal);
  return { state, operations };
}

const restartMs = 10_000;

/** A driver reconnects by itself, so reaching the end of `run` means that it has a bug. */
async function keepRunning(
  driver: Driver,
  state: LiveState,
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted) {
    try {
      await driver.run((update) => {
        if (!signal.aborted) state.report(driver.id, update);
      }, signal);
      if (signal.aborted) return;
      throw new Error("The driver stopped by itself.");
    } catch (error) {
      if (signal.aborted) return;
      logError(`The driver ${driver.id} failed`, error);
      state.report(driver.id, {
        connection: {
          state: "failed",
          problem: `${driver.name} stopped answering for an unexpected reason. The server log has the details.`,
        },
      });
    }
    await Bun.sleep(restartMs);
  }
}
