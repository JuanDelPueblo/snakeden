import type { Database } from "bun:sqlite";
import { dirname, join } from "node:path";
import type { Den } from "../core/den.ts";
import type {
  DescribeImage,
  Driver,
  TopicEvent,
  TopicsDriver,
} from "../core/drivers.ts";
import type { Api } from "../core/http.ts";
import type { MachineCare } from "../core/machine-care.ts";
import { MachineList } from "../core/machine-list.ts";
import type { MachineDoor } from "../core/server.ts";
import type { Settings } from "../core/settings.ts";
import { machineCare } from "./agent/index.ts";
import { githubDriver } from "./github/index.ts";
import { ntfyDriver } from "./ntfy/index.ts";
import { describeImages } from "./registry/index.ts";
import { writeConnections } from "./sample/connections.ts";
import { writeDevices, writeHistory, writeName } from "./sample/history.ts";
import { sampleHomelab } from "./sample/index.ts";

export type Systems = {
  machines: MachineList;
  /** Each machine that joins gets a driver of its own later. */
  drivers: Driver[];
  care: MachineCare;
  /** Where the agents of machines connect. The sample system has none. */
  door?: MachineDoor;
  /** Asks registries about images. */
  describeImage: DescribeImage;
  /** The one of `drivers` whose messages arrive through `receive`, and the topics from the settings. */
  messages?: { driver: TopicsDriver; topics: string[] };
  /** The config repo, as "owner/name". */
  repo?: string;
  /** The pretend one of the sample system. */
  homeDen?: (den: Den, url: URL) => Api;
};

/** The machines to show and the drivers that read them. This is the only place that knows them all. */
export function connectSystems(
  settings: Settings,
  database: Database,
  receive: (event: TopicEvent) => void,
  /** The config repo of the main den, for a home den. */
  homeRepo: () => string | undefined = () => undefined,
): Systems {
  if (settings.sample) {
    if (settings.sample !== "empty") {
      writeHistory(database, settings.sample);
      writeDevices(database);
      writeName(database);
      writeConnections(database, settings.sample);
    }
    return sampleHomelab(settings.sample, 1, receive);
  }

  const { ntfy, github, home } = settings;
  const machines = new MachineList();
  const looking = machineCare({
    database,
    dataFolder: settings.dataFolder,
    url: settings.url,
    machines,
    // Next to the program, like the web app. `src` has only the script and no programs.
    agentFolder: join(dirname(Bun.main), "agent"),
    repo: home ? homeRepo : github?.repo,
    homeKey: home?.key,
    access: {
      ...(github && {
        repo: {
          url: `https://github.com/${github.repo}.git`,
          token: github.machinesToken,
        },
      }),
    },
  });
  const messages = ntfy && {
    driver: ntfyDriver({ ...ntfy, database, deliver: receive }),
    topics: ntfy.topics,
  };
  return {
    machines,
    ...looking,
    drivers: [
      ...(github
        ? [
            githubDriver({
              ...{ ...github, database },
              onNewMachinesToken: (token) => looking.care.renewRepoToken(token),
            }),
          ]
        : []),
      ...(messages ? [messages.driver] : []),
    ],
    describeImage: describeImages(),
    messages,
  };
}
