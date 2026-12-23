// The program of a den in a container, for whole-system.own-den.test.ts. It's the real one, except that
// GitHub and the push service are on the same computer and that it looks at everything more often.
import { Database } from "bun:sqlite";
import { hideInLog, logError } from "./core/log.ts";
import { checkFolders, readSettings, secretsOf } from "./core/settings.ts";
import { MachineList } from "./core/machine-list.ts";
import { machineCare } from "./drivers/agent/index.ts";
import { githubDriver } from "./drivers/github/index.ts";
import { start } from "./start.ts";

const { GITHUB_AT = "", PUSH_AT = "", MISTAKE = "" } = process.env;
/** The address of the home den, and which computer that one plays. */
const { HOME_AT, BOOT_ID } = process.env;

process.on("unhandledRejection", (error) =>
  logError("An error was not handled", error),
);

if (MISTAKE === "crashes") {
  console.error("This version is broken.");
  process.exit(3);
}
if (MISTAKE === "is silent")
  await new Promise(() => setInterval(() => {}, 1000));

const settings = readSettings(process.env);
if (MISTAKE === "crashes at home" && settings.home) {
  console.error("This version is broken at home.");
  process.exit(5);
}
checkFolders(settings);
hideInLog(secretsOf(settings));

if (MISTAKE === "ruins the data") {
  const database = new Database(`${settings.dataFolder}/snakeden.sqlite`);
  // As a newer version does it, which then finds out that it can't go on.
  database.run("DELETE FROM operations");
  database.run("DROP TABLE IF EXISTS push_devices");
  database.run("PRAGMA user_version = 999");
  database.close();
  await Bun.write(`${settings.dataFolder}/vapid.json`, "{}");
  console.error("This version can't read what it has written.");
  process.exit(4);
}

const { stop } = start(
  settings,
  (database, _, homeRepo) => {
    const machines = new MachineList();
    const { github, home, dataFolder, url } = settings;
    return {
      machines,
      ...machineCare(
        {
          ...{ database, dataFolder, url, machines, agentFolder: "/nowhere" },
          repo: home ? homeRepo : github?.repo,
          homeKey: home?.key,
          ...(github && {
            access: { repo: { url: `https://github.com/${github.repo}.git` } },
          }),
        },
        {
          pace: { askMs: 300, reportEveryMs: 1, mostMessages: 2000 },
          ownBootId: BOOT_ID,
        },
      ),
      drivers: github
        ? [
            githubDriver(
              { ...github, database, api: GITHUB_AT },
              ...([5, 500] as const),
            ),
          ]
        : [],
      describeImage: async (image) => ({ image, volumes: [], ports: [] }),
    };
  },
  {},
  {
    isPushService: (endpoint) => endpoint.startsWith(PUSH_AT),
    home: {
      url: HOME_AT,
      setUp: { askMs: 200 },
      keepUp: { lookMs: 500, provenMs: 2000 },
      isOutsideThere: async () => true,
    },
  },
);
console.log(`SnakeDen is ready at ${settings.url.origin}`);
process.once("SIGTERM", () => void stop().finally(() => process.exit(0)));
