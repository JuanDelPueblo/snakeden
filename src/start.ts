import type { Server } from "bun";
import type { Database } from "bun:sqlite";
import { dirname, join } from "node:path";
import { backUpDaily, openDatabase } from "./core/database.ts";
import { startDen } from "./core/den.ts";
import type { TopicEvent } from "./core/drivers.ts";
import { Keys } from "./core/keys.ts";
import { logError } from "./core/log.ts";
import { type App, serveDen } from "./core/server.ts";
import type { Settings } from "./core/settings.ts";
import type { Systems } from "./drivers/index.ts";
import { activityApi } from "./features/activity/api.ts";
import { appsApi } from "./features/apps/api.ts";
import { updateByItself } from "./features/apps/automatic.ts";
import { installApi } from "./features/apps/install/api.ts";
import { settingsApi } from "./features/apps/settings-api.ts";
import { resumeChanges } from "./features/apps/update-app.ts";
import { automationsApi } from "./features/automations/api.ts";
import { commandLineApi } from "./features/command-line/api.ts";
import { commandPrograms } from "./features/command-line/programs.ts";
import { configApi } from "./features/config/api.ts";
import { machinesApi } from "./features/machines/api.ts";
import { notificationsApi } from "./features/notifications/api.ts";
import { Notifications } from "./features/notifications/notifications.ts";
import { profileApi } from "./features/profile/api.ts";
import { backupsApi } from "./features/backups/api.ts";
import { sharesApi } from "./features/storage/api.ts";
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
  /** Only tests change these. */
  {
    updates,
    // Next to the program, like the web app. `src` has only the script and no programs.
    programs = join(dirname(Bun.main), "agent"),
  }: { updates?: Parameters<typeof updateByItself>[2]; programs?: string } = {},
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
    care,
    door,
    describeImage,
    ...systems
  } = connect(database, (event) => notifications.receive(event));
  const den = startDen({ ...systems, database }, stopping.signal);
  notifications.start(den, topics, stopping.signal);
  care.start(den, stopping.signal);
  resumeChanges(den);
  den.operations.interruptRest();
  updateByItself(den, stopping.signal, updates);
  const keys = new Keys(database, settings);
  const features = [
    appsApi,
    settingsApi,
    installApi(describeImage),
    vmsApi({ origin: settings.url.origin }),
    sharesApi,
    backupsApi,
    automationsApi,
    configApi,
    activityApi,
    profileApi(database),
    machinesApi(care),
    commandLineApi(keys, settings.url),
  ];
  const server = serveDen(
    den,
    settings,
    [...features.map((api) => api(den)), notificationsApi(notifications)],
    { ...app, ...commandPrograms(programs, settings.url) },
    door,
    keys,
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
