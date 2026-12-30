import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import type { MachineCare } from "../../core/machine-care.ts";
import type { MachineList } from "../../core/machine-list.ts";
import type { MachineDoor } from "../../core/server.ts";
import type { ConfigAccess } from "../../agent/protocol.ts";
import { releaseKey } from "../../agent/release-key.ts";
import type { KeyPair } from "../../agent/seal.ts";
import { agentCare, type CareOptions } from "./care.ts";
import { machineDoor } from "./door.ts";
import { denKeys } from "./keys.ts";
import { admitOwnMachine } from "./own-machine.ts";
import { type Pace, realPace } from "./pace.ts";
import { readNewest, readReleases } from "./releases.ts";
import { MachineStore } from "./store.ts";

type Options = {
  database: Database;
  dataFolder: string;
  url: URL;
  machines: MachineList;
  /** Has the script that adds a machine, and the programs for it. */
  agentFolder: string;
  /** As in `CareOptions`. */
  repo?: CareOptions["repo"];
  access?: ConfigAccess;
  /** The key of a home den. The main den has told it to the machines. */
  homeKey?: KeyPair;
};

/** Looks after the machines, and lets them in. */
export function machineCare(
  options: Options,
  /** Only tests change these. */
  forTests: {
    pace?: Partial<Pace>;
    now?: () => number;
    ownBootId?: string;
    releaseKey?: string;
  } = {},
): {
  care: MachineCare;
  door: MachineDoor;
} {
  const { database, dataFolder, url, machines, agentFolder } = options;
  const { repo, access, homeKey } = options;
  const pace = { ...realPace, ...forTests.pace };
  let keys: KeyPair | undefined = homeKey;
  const store = new MachineStore(database);
  admitOwnMachine(dataFolder, store, (forTests.now ?? Date.now)());
  const { care, doorman } = agentCare({
    store,
    keys: () => (keys ??= denKeys(dataFolder, store)),
    origin: url.origin,
    machines,
    findRelease: readReleases(agentFolder, forTests.releaseKey ?? releaseKey),
    findNewest: readNewest(agentFolder),
    ownBootId: forTests.ownBootId ?? readBootId(),
    repo,
    access,
    isHome: homeKey !== undefined,
    pace,
    now: forTests.now ?? Date.now,
  });
  return { care, door: machineDoor(doorman, agentFolder, pace) };
}

/** A container has that of its machine. */
function readBootId(): string | undefined {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    return undefined;
  }
}
