import type { Database } from "bun:sqlite";
import { dirname, join } from "node:path";
import type { Driver, TopicEvent } from "../core/drivers.ts";
import type { MachineCare } from "../core/machine-care.ts";
import { MachineList } from "../core/machine-list.ts";
import type { MachineDoor } from "../core/server.ts";
import type { Settings } from "../core/settings.ts";
import { githubDriver } from "./github/index.ts";
import { machineCare } from "./helper/index.ts";
import { komodoDriver } from "./komodo/index.ts";
import { komodoServers } from "./komodo/servers.ts";
import { ntfyDriver } from "./ntfy/index.ts";
import { writeExamples } from "./sample/examples.ts";
import { writeDevices, writeHistory, writeName } from "./sample/history.ts";
import { sampleHomelab } from "./sample/index.ts";
import { trueNasDriver } from "./truenas/index.ts";

export type Systems = {
  machines: MachineList;
  drivers: Driver[];
  /** Missing when nothing can look after machines. */
  care?: MachineCare;
  /** Where the helpers of machines connect. */
  door?: MachineDoor;
  /** The topics whose messages arrive through `receive`. */
  topics?: string[];
  /** Set when the apps are only pretend, so that nothing answers at their addresses. */
  addresses?: {
    /** Resolves to a status of HTTP, or to undefined when nothing answers. */
    ask: (url: string) => Promise<number | undefined>;
    patience: { forMs: number; everyMs: number };
  };
};

/** The machines to show and the drivers that read them. This is the only place that knows them all. */
export function connectSystems(
  settings: Settings,
  database: Database,
  receive: (event: TopicEvent) => void,
): Systems {
  if (settings.sample) {
    writeExamples(database, settings.sample);
    if (settings.sample !== "empty") {
      writeHistory(database, settings.sample);
      writeDevices(database);
      writeName(database);
    }
    return sampleHomelab(settings.sample, 1, receive);
  }

  const { komodo, trueNasKeys, ntfy, github } = settings;
  const list = new MachineList(settings.machines);
  const machines = list.entries;
  const { care, door } = machineCare({
    database,
    dataFolder: settings.dataFolder,
    url: settings.url,
    machines: list,
    appsHost: komodoServers(komodo!),
    // Next to the program, like the web app. `src` has only the script and no programs.
    helperFolder: join(dirname(Bun.main), "helper"),
  });
  return {
    machines: list,
    care,
    door,
    // When two drivers know the same thing about a machine, the later one wins. TrueNAS leaves the
    // file cache out of the memory in use and Komodo doesn't, so TrueNAS comes last.
    drivers: [
      komodoDriver({
        ...komodo!,
        machines,
        // A machine with a helper warns about its disks itself.
        watchesDisks(id) {
          const machine = list.find(id);
          return machine?.system === "debian" && !machine.canGetHelper;
        },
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
