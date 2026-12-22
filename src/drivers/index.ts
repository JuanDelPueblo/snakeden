import type { Database } from "bun:sqlite";
import type { Driver } from "../core/drivers.ts";
import type { Settings } from "../core/settings.ts";
import type { Machine } from "../core/types.ts";
import { komodoDriver } from "./komodo/index.ts";
import { writeHistory } from "./sample/history.ts";
import { sampleHomelab } from "./sample/index.ts";
import { trueNasDriver } from "./truenas/index.ts";

export type Systems = {
  machines: Pick<Machine, "id" | "name">[];
  drivers: Driver[];
};

/** The machines to show and the drivers that read them. This is the only place that knows them all. */
export function connectSystems(
  settings: Settings,
  database: Database,
): Systems {
  if (settings.sample) {
    if (settings.sample !== "empty") writeHistory(database, settings.sample);
    return sampleHomelab(settings.sample);
  }

  const { machines, komodo, trueNasKeys } = settings;
  return {
    machines: machines.map(({ id, name }) => ({ id, name })),
    // When two drivers know the same thing about a machine, the later one wins. TrueNAS leaves the
    // file cache out of the memory in use and Komodo doesn't, so TrueNAS comes last.
    drivers: [
      komodoDriver({ ...komodo!, machines }),
      ...machines.flatMap(({ id, name, truenas }) =>
        truenas
          ? trueNasDriver({
              ...truenas,
              machine: { id, name },
              key: trueNasKeys.get(id)!,
            })
          : [],
      ),
    ],
  };
}
