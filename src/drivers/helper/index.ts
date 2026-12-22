import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import type { AppsHost } from "../../core/apps-host.ts";
import type { MachineCare } from "../../core/machine-care.ts";
import type { MachineList } from "../../core/machine-list.ts";
import type { MachineDoor } from "../../core/server.ts";
import { releaseKey } from "../../helper/release-key.ts";
import type { KeyPair } from "../../helper/seal.ts";
import { helperCare } from "./care.ts";
import { machineDoor } from "./door.ts";
import { denKeys } from "./keys.ts";
import { type Pace, realPace } from "./pace.ts";
import { readReleases } from "./releases.ts";
import { MachineStore } from "./store.ts";

type Options = {
  database: Database;
  dataFolder: string;
  url: URL;
  machines: MachineList;
  /** Without it, a machine that joins can't run apps. */
  appsHost?: AppsHost;
  /** Has the script that adds a machine, and the programs for it. */
  helperFolder: string;
};

/** Looks after the machines that have a helper, and lets them in. */
export function machineCare(
  { database, dataFolder, url, machines, appsHost, helperFolder }: Options,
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
  /** Whether Komodo on this machine is kept at the right version by itself. */
  updatesKomodo: (machineId: string) => boolean;
} {
  const pace = { ...realPace, ...forTests.pace };
  let keys: KeyPair | undefined;
  const store = new MachineStore(database);
  const { care, doorman, updatesKomodo } = helperCare({
    store,
    keys: () => (keys ??= denKeys(dataFolder, store)),
    origin: url.origin,
    machines,
    appsHost,
    findRelease: readReleases(helperFolder, forTests.releaseKey ?? releaseKey),
    ownBootId: forTests.ownBootId ?? readBootId(),
    pace,
    now: forTests.now ?? Date.now,
  });
  return {
    care,
    door: machineDoor(doorman, helperFolder, pace),
    updatesKomodo,
  };
}

/** A container has that of its machine. */
function readBootId(): string | undefined {
  try {
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  } catch {
    return undefined;
  }
}
