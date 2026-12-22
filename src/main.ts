import { join } from "node:path";
import { backUpDaily, openDatabase } from "./core/database.ts";
import { startDen } from "./core/den.ts";
import { hideInLog, logError } from "./core/log.ts";
import { serveDen } from "./core/server.ts";
import { readSettings, secretsOf, SettingsError } from "./core/settings.ts";
import { connectSystems } from "./drivers/index.ts";
import { activityApi } from "./features/activity/api.ts";
import { appsApi } from "./features/apps/api.ts";
import { automationsApi } from "./features/automations/api.ts";
import { configApi } from "./features/config/api.ts";
import { vmsApi } from "./features/vms/api.ts";
import page from "./web/index.html";

function start(): void {
  const settings = readSettings(process.env);
  hideInLog(secretsOf(settings));

  const database = openDatabase(settings.dataFolder);
  const backUp = () => {
    try {
      backUpDaily(database, settings.dataFolder);
    } catch (error) {
      logError("Couldn't back up the database", error);
    }
  };
  backUp();
  const backupTimer = setInterval(backUp, 60 * 60 * 1000);

  const stopping = new AbortController();
  const den = startDen(
    { ...connectSystems(settings), database },
    stopping.signal,
  );
  const server = serveDen(
    den,
    settings,
    [
      appsApi(den),
      vmsApi(den),
      automationsApi(den),
      configApi(den),
      activityApi(den),
    ],
    { page, publicFolder: join(import.meta.dir, "web/public") },
  );
  console.log(`SnakeDen is ready at ${settings.url.origin}`);

  const stop = async () => {
    stopping.abort();
    clearInterval(backupTimer);
    // Event streams never end by themselves, so this closes them.
    await server.stop(true);
    database.close();
    process.exit(0);
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

try {
  start();
} catch (error) {
  if (error instanceof SettingsError) console.error(error.message);
  else logError("SnakeDen couldn't start", error);
  process.exit(1);
}
