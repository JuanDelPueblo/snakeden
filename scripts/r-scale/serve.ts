import { rmSync } from "node:fs";
import { readSettings } from "../../src/core/settings.ts";
import { builtApp } from "../../src/core/web-files.ts";
import { start } from "../../src/start.ts";
import { drivers, fillHistory, fillInbox, full } from "./big.ts";
const port = Number(process.env.R_PORT ?? 5180);
const folder = `.data/r-scale-${port}`;
rmSync(folder, { recursive: true, force: true });
const statsMs = Number(process.env.STATS_MS ?? 10_000);
const small = process.env.SMALL ? { apps: 30, machines: 3, pools: 4, vms: 6, updates: 3 } : full;
const den = start(readSettings({ PORT: String(port), DEN_URL: `http://localhost:${port}`, DEN_PASSWORD: "only for this measurement", DEN_SESSION_KEY: "only for this measurement, nothing real", DEN_DATA: folder, SAMPLE: "homelab" }), (database) => {
  fillHistory(database, 20000); fillInbox(database, 2000);
  const { machines, drivers: list, world } = drivers(small, { statsMs });
  // A line on stdin changes one app, as a restart does.
  let state = "running";
  process.stdin.on("data", () => { state = state === "running" ? "stopped" : "running"; world.apps[5]!.state = state as "running"; poke(); });
  const komodo = list[0]!; const run = komodo.run; let poke = () => {};
  komodo.run = (report, signal) => { poke = () => report({ apps: world.apps.map((a) => ({ ...a })), appFiles: world.appFiles }); return run(report, signal); };
  return { machines, drivers: list };
}, await builtApp("dist/web"));
console.log("ready", den.server.port);
if (process.env.MEMORY) setInterval(() => console.log("rss", Math.round(process.memoryUsage().rss / 1e6)), 5000);
