import type { Server } from "bun";
import type { Database } from "bun:sqlite";
import { backUpDaily, openDatabase } from "./core/database.ts";
import { startDen } from "./core/den.ts";
import { logError } from "./core/log.ts";
import { type App, serveDen } from "./core/server.ts";
import type { Settings } from "./core/settings.ts";
import type { Systems } from "./drivers/index.ts";
import { activityApi } from "./features/activity/api.ts";
import { appsApi } from "./features/apps/api.ts";
import { automationsApi } from "./features/automations/api.ts";
import { configApi } from "./features/config/api.ts";
import { vmsApi } from "./features/vms/api.ts";

const hour = 60 * 60 * 1000;

/** Puts the parts of the den together and starts them. */
export function start(
  settings: Settings,
  connect: (database: Database) => Systems,
  app: App,
): { server: Server<undefined>; stop: () => Promise<void> } {
  const database = openDatabase(settings.dataFolder);
  const backUp = () => {
    try {
      backUpDaily(database, settings.dataFolder);
    } catch (error) {
      logError("Couldn't back up the database", error);
    }
  };
  backUp();
  const backupTimer = setInterval(backUp, hour);

  const stopping = new AbortController();
  const den = startDen({ ...connect(database), database }, stopping.signal);
  const features = [appsApi, vmsApi, automationsApi, configApi, activityApi];
  const server = serveDen(
    den,
    settings,
    features.map((api) => api(den)),
    app,
  );

  return {
    server,
    async stop() {
      stopping.abort();
      clearInterval(backupTimer);
      // Event streams never end by themselves, so this closes them.
      await server.stop(true);
      database.close();
    },
  };
}
