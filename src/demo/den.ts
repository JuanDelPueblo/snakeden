/** The den of the demo. It is the real one with the pretend homelab, and starts anew with every page. */
import { migrate } from "@/core/database.ts";
import { connectSample } from "@/drivers/sample/connect.ts";
import type { Trouble } from "@/drivers/sample/trouble.ts";
import { start } from "@/start.ts";
import { origin, whyNotInDemo } from "./page.ts";
import { Database, loadSqlite } from "./platform/sqlite.ts";

export const password = "snakeden";

export async function startDemoDen(): Promise<{
  trouble: Trouble;
  stop: () => Promise<void>;
}> {
  await loadSqlite();
  let trouble: Trouble;
  const { stop } = start(
    {
      ...{ url: new URL(origin), port: 0, password },
      sessionKey: crypto.randomUUID(),
      ...{ dataFolder: "/data", development: false, sample: "homelab" },
    },
    (database, receive) => {
      const systems = connectSample("homelab", database, receive);
      trouble = systems.trouble;
      return systems;
    },
    {},
    {
      programs: "/nowhere",
      whyClosed: (_, path) => whyNotInDemo(path),
      storage: {
        open() {
          const database = new Database() as unknown as Parameters<
            typeof migrate
          >[0];
          migrate(database);
          return database;
        },
        backUp() {},
      },
    },
  );
  await fetch("/api/login", {
    method: "POST",
    body: JSON.stringify({ password }),
  });
  return { trouble: trouble!, stop };
}
