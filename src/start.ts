import type { Server } from "bun";
import type { Database } from "bun:sqlite";
import { backUpDaily, openDatabase } from "./core/database.ts";
import { startDen } from "./core/den.ts";
import type { TopicEvent } from "./core/drivers.ts";
import { logError } from "./core/log.ts";
import { type App, serveDen } from "./core/server.ts";
import type { Settings } from "./core/settings.ts";
import type { Systems } from "./drivers/index.ts";
import { activityApi } from "./features/activity/api.ts";
import { appsApi } from "./features/apps/api.ts";
import { installApi } from "./features/apps/install/api.ts";
import { askAddress } from "./features/apps/install/install.ts";
import { Records } from "./features/apps/install/records.ts";
import { settingsApi } from "./features/apps/settings-api.ts";
import { automationsApi } from "./features/automations/api.ts";
import { configApi } from "./features/config/api.ts";
import { machinesApi } from "./features/machines/api.ts";
import { notificationsApi } from "./features/notifications/api.ts";
import { Notifications } from "./features/notifications/notifications.ts";
import { profileApi } from "./features/profile/api.ts";
import { vmsApi } from "./features/vms/api.ts";

const hour = 60 * 60 * 1000;

/** Puts the parts of the den together and starts them. */
export function start(
  settings: Settings,
  connect: (
    database: Database,
    receive: (event: TopicEvent) => void,
  ) => Systems,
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
  const notifications = new Notifications({
    database,
    folder: settings.dataFolder,
    url: settings.url,
  });
  const {
    topics = [],
    addresses = { ask: askAddress, patience: { forMs: 90_000, everyMs: 2000 } },
    care,
    door,
    ...systems
  } = connect(database, (event) => notifications.receive(event));
  const den = startDen({ ...systems, database }, stopping.signal);
  notifications.start(den, topics, stopping.signal);
  const records = new Records(database, den.state);
  records.follow(stopping.signal);
  const installs = { den, records, ...addresses };
  care?.start(den, stopping.signal);
  const features = [
    () => appsApi(den, installs),
    () => installApi(installs),
    settingsApi,
    vmsApi,
    automationsApi,
    configApi,
    activityApi,
    profileApi(database),
    ...(care ? [machinesApi(care)] : []),
  ];
  const server = serveDen(
    den,
    settings,
    [...features.map((api) => api(den)), notificationsApi(notifications)],
    app,
    door,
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
