import type { Database } from "bun:sqlite";
import type { ConnectionEvent, Driver, DriverUpdate } from "./drivers.ts";
import { logError } from "./log.ts";
import { Operations } from "./operations.ts";
import { LiveState } from "./state.ts";
import type { MachineList } from "./machine-list.ts";

/** What a feature's API works with. */
export type Den = {
  state: LiveState;
  operations: Operations;
  /** For a system that appears while the den runs. The answer is the function that takes it out again. */
  addDriver: (driver: Driver) => () => void;
};

export function startDen(
  options: {
    machines: MachineList;
    drivers: Driver[];
    database: Database;
    /** Hears what has happened on the connections, by the id of the driver. */
    onEvents?: (driverId: string, events: ConnectionEvent[]) => void;
  },
  signal: AbortSignal,
): Den {
  const state = new LiveState(options.machines.entries, options.drivers);
  const operations = new Operations(options.database, state);
  /** The apps that were asked about since the last look at the proposed versions. */
  const checked = new Set<string>();
  /** An update installs whatever else Git has for the app, so that has to be known before it. */
  function checkFiles({ updates }: DriverUpdate) {
    if (updates) checked.clear();
    for (const { id, updates } of state.read().apps) {
      if (!updates || checked.has(id)) continue;
      checked.add(id);
      void state.find("apps", id)?.driver.checkFiles(id);
    }
  }
  /** The starts that a driver knows of, by settings and commit. */
  const known = new Set<string>();
  function checkSettings({ updates, appFiles }: DriverUpdate) {
    if (!updates && !appFiles) return;
    for (const { id, runs, driver } of state.startedSettings()) {
      const key = `${id} ${runs}`;
      if (known.has(key)) continue;
      known.add(key);
      // The next look at the apps asks again.
      driver.checkSettings(id, runs).catch(() => known.delete(key));
    }
  }
  const onReport = (update: DriverUpdate, { id }: Driver) => {
    if (update.events) options.onEvents?.(id, update.events);
    checkFiles(update);
    checkSettings(update);
  };
  for (const driver of options.drivers) {
    void keepRunning(driver, state, onReport, signal);
  }
  options.machines.onChange(() => state.machinesChanged());
  return {
    state,
    operations,
    addDriver(driver) {
      const removed = new AbortController();
      state.addDriver(driver);
      void keepRunning(
        driver,
        state,
        onReport,
        AbortSignal.any([signal, removed.signal]),
      );
      return () => {
        removed.abort();
        state.removeDriver(driver.id);
      };
    },
  };
}

const restartMs = 10_000;

/** A driver reconnects by itself, so reaching the end of `run` means that it has a bug. */
async function keepRunning(
  driver: Driver,
  state: LiveState,
  onReport: (update: DriverUpdate, driver: Driver) => void,
  signal: AbortSignal,
): Promise<void> {
  while (!signal.aborted) {
    try {
      await driver.run((update) => {
        if (signal.aborted) return;
        state.report(driver.id, update);
        onReport(update, driver);
      }, signal);
      if (signal.aborted) return;
      throw new Error("The driver stopped by itself.");
    } catch (error) {
      if (signal.aborted) return;
      logError(`The driver ${driver.id} failed`, error);
      state.report(driver.id, {
        connection: {
          state: "failed",
          problem:
            "Something unexpected went wrong. The server log has the details.",
        },
      });
    }
    await Bun.sleep(restartMs);
  }
}
