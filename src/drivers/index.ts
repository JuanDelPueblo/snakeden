import type { Database } from "bun:sqlite";
import type { Driver, TopicEvent } from "../core/drivers.ts";
import type { Settings } from "../core/settings.ts";
import type { Machine } from "../core/types.ts";
import { sampleHomelab } from "./sample/index.ts";

export type Systems = {
  machines: Pick<Machine, "id" | "name">[];
  drivers: Driver[];
  /** The topics whose messages arrive through `receive`. */
  topics?: string[];
};

/** The machines to show and the drivers that read them. This is the only place that knows them all. */
export function connectSystems(
  settings: Settings,
  _database: Database,
  receive: (event: TopicEvent) => void,
): Systems {
  if (settings.sample) return sampleHomelab(settings.sample, 1, receive);

  // MERGE: import the drivers, remove the error and return this.
  //
  // const { machines, komodo, trueNasKeys, ntfy } = settings;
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
  //     ...(ntfy ? [ntfyDriver({ ...ntfy, database, deliver: receive })] : []),
  //   ],
  //   topics: ntfy?.topics,
  // };
  throw new Error("The drivers for real machines aren't part of this build.");
}
