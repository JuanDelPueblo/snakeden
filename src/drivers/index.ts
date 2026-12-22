import type { Database } from "bun:sqlite";
import type { Driver, TopicEvent } from "../core/drivers.ts";
import type { Settings } from "../core/settings.ts";
import type { Machine } from "../core/types.ts";
import { githubDriver } from "./github/index.ts";
import { komodoDriver } from "./komodo/index.ts";
import { ntfyDriver } from "./ntfy/index.ts";
import { writeDevices, writeHistory, writeName } from "./sample/history.ts";
import { sampleHomelab } from "./sample/index.ts";
import { trueNasDriver } from "./truenas/index.ts";

export type Systems = {
  machines: Pick<Machine, "id" | "name">[];
  drivers: Driver[];
  /** The topics whose messages arrive through `receive`. */
  topics?: string[];
};

/** The machines to show and the drivers that read them. This is the only place that knows them all. */
export function connectSystems(
  settings: Settings,
  database: Database,
  receive: (event: TopicEvent) => void,
): Systems {
  if (settings.sample) {
    if (settings.sample !== "empty") {
      writeHistory(database, settings.sample);
      writeDevices(database);
      writeName(database);
    }
    return sampleHomelab(settings.sample, 1, receive);
  }

  const { machines, komodo, trueNasKeys, ntfy, github } = settings;
  return {
    machines: machines.map(({ id, name }) => ({ id, name })),
    // When two drivers know the same thing about a machine, the later one wins. TrueNAS leaves the
    // file cache out of the memory in use and Komodo doesn't, so TrueNAS comes last.
    drivers: [
      komodoDriver({
        ...komodo!,
        machines,
        repo: github && { name: github.repo },
      }),
      ...machines.flatMap(({ id, name, truenas }) =>
        truenas
          ? trueNasDriver({
              ...truenas,
              machine: { id, name },
              key: trueNasKeys.get(id)!,
              database,
            })
          : [],
      ),
      ...(github ? [githubDriver({ ...github, database })] : []),
      ...(ntfy ? [ntfyDriver({ ...ntfy, database, deliver: receive })] : []),
    ],
    topics: ntfy?.topics,
  };
}
