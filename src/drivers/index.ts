import type { Database } from "bun:sqlite";
import type { Driver } from "../core/drivers.ts";
import type { Settings } from "../core/settings.ts";
import type { Machine } from "../core/types.ts";
import { sampleHomelab } from "./sample/index.ts";

export type Systems = {
  machines: Pick<Machine, "id" | "name">[];
  drivers: Driver[];
};

/** The machines to show and the drivers that read them. This is the only place that knows them all. */
export function connectSystems(
  settings: Settings,
  _database: Database,
): Systems {
  if (settings.sample) return sampleHomelab(settings.sample);

  // MERGE: import the drivers, remove the error and return this.
  //
  // const { machines, komodo, trueNasKeys } = settings;
  // return {
  //   machines: machines.map(({ id, name }) => ({ id, name })),
  //   drivers: [
  //     komodoDriver({ ...komodo!, machines }),
  //     ...machines.flatMap(({ id, name, truenas }) =>
  //       truenas
  //         ? trueNasDriver({
  //             ...truenas,
  //             machine: { id, name },
  //             key: trueNasKeys.get(id)!,
  //           })
  //         : [],
  //     ),
  //   ],
  // };
  throw new Error("The drivers for real machines aren't part of this build.");
}
