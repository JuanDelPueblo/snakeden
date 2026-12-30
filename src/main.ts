import { join } from "node:path";
import { databaseProblem } from "./core/database.ts";
import { hideInLog, logError } from "./core/log.ts";
import {
  checkFolders,
  readSettings,
  secretsOf,
  SettingsError,
} from "./core/settings.ts";
import { appFromSource, builtApp, webVersion } from "./core/web-files.ts";
import { connectSystems } from "./drivers/index.ts";
import { start } from "./start.ts";

// One forgotten error in a driver should not take the whole den down.
process.on("unhandledRejection", (error) =>
  logError("An error was not handled", error),
);

try {
  const settings = readSettings(process.env);
  checkFolders(settings);
  if (!settings.sample) hideInLog(secretsOf(settings));

  const web = join(import.meta.dir, "web");
  const app = settings.development
    ? await appFromSource((await import("./web/index.html")).default, web)
    : await builtApp(web);
  const { stop } = start(
    settings,
    (database, receive) => connectSystems(settings, database, receive),
    app,
    {
      webVersion: settings.development ? undefined : await webVersion(web),
    },
  );
  console.log(`SnakeDen is ready at ${settings.url.origin}`);

  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => void stop().finally(() => process.exit(0)));
  }
} catch (error) {
  if (error instanceof SettingsError) console.error(error.message);
  else logError(databaseProblem(error) ?? "SnakeDen couldn't start", error);
  process.exit(1);
}
