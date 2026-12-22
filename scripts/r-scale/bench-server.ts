import { mkdtempSync } from "node:fs";
import { LiveState } from "../../src/core/state.ts";
import { openDatabase } from "../../src/core/database.ts";
import { Operations } from "../../src/core/operations.ts";
import { drivers, fillHistory, fillInbox, full, type Size } from "./big.ts";
import { Inbox } from "../../src/features/notifications/inbox.ts";

const ms = (f: () => void, n = 15) => { const t: number[] = []; for (let i = 0; i < n; i++) { const s = performance.now(); f(); t.push(performance.now() - s); } t.sort((a, b) => a - b); return `median ${t[n >> 1]!.toFixed(2)} ms, worst ${t.at(-1)!.toFixed(2)}`; };
for (const [label, size, github] of [["30 apps", { apps: 30, machines: 2, pools: 4, vms: 6, updates: 5 }, true], ["300 apps, no github", full, false], ["300 apps, github", full, true]] as [string, Size, boolean][]) {
  const { machines, drivers: list, world: w } = drivers(size, { github });
  const state = new LiveState(machines, list);
  state.report("komodo", { connection: { state: "connected" }, apps: w.apps, ...(github && { appFiles: w.appFiles }), machines: machines.map(({ id }) => ({ id, online: true })), automations: w.automations });
  for (const { id } of machines) state.report(`truenas:${id}`, { connection: { state: "connected" }, pools: w.pools.filter((p) => p.machineId === id), vms: w.vms.filter((v) => v.machineId === id) });
  if (github) state.report("github", { connection: { state: "connected" }, updates: w.updates });
  await Bun.sleep(300);
  let bytes = 0; state.subscribe((json) => { bytes = json.length; if (github && size === full) Bun.write("/tmp/claude-0/s/163977380621/scratchpad/r-scale-state.json", json); })();
  console.log(`\n== ${label}: whole state ${bytes} B`);
  const s = state.read(); for (const [k, v] of Object.entries(s)) { const j = JSON.stringify(v); if (j.length > 1000) console.log(`   ${k}: ${j.length} B, gzip ${Bun.gzipSync(j).length}`); }
  console.log("report apps (every 30 s, after each change)", ms(() => state.report("komodo", { apps: w.apps, ...(github && { appFiles: w.appFiles }) })));
  console.log("report pools of one machine", ms(() => state.report(`truenas:${machines[0]!.id}`, { pools: w.pools.filter((p) => p.machineId === machines[0]!.id) })));
  console.log("report statistics", ms(() => state.report(`truenas:${machines[0]!.id}`, { machines: [{ id: machines[0]!.id, online: true, cpuUse: Math.random() }] })));
}
const folder = mkdtempSync("/tmp/claude-0/s/163977380621/scratchpad/r-scale-db-");
const db = openDatabase(folder); fillHistory(db, 20000); fillInbox(db, 2000);
const { machines, drivers: list } = drivers(full);
const state = new LiveState(machines, list);
const ops = new Operations(db, state);
const last = db.query<{ id: string }, []>("SELECT id FROM operations ORDER BY id LIMIT 1 OFFSET 200").get()!.id;
console.log("\nhistory first page", ms(() => ops.page({})));
console.log("history very old page", ms(() => ops.page({ before: last })));
console.log("history of one app", ms(() => ops.page({ targetId: "machine-3/app-3" })));
console.log("history of an app without any", ms(() => ops.page({ targetId: "none/none" })));
console.log("failed only", ms(() => ops.page({ failed: true })));
console.log("automation with no runs (watcher, each 5 s per failed one)", ms(() => ops.page({ targetId: "procedure/auto-0", targetKind: "automation" })));
const inbox = new Inbox(db, { changed() {}, push() {} });
console.log("inbox page", ms(() => inbox.page({}))); console.log("inbox page unread", ms(() => inbox.page({ unread: true })));
let n = 0; console.log("inbox save", ms(() => inbox.save({ key: `x${n++}`, source: "topic:lab", at: Date.now(), level: "info", title: "x" }, "none")));
console.log(db.query("EXPLAIN QUERY PLAN SELECT operation FROM operations WHERE ($b IS NULL OR id < $b) AND ($t IS NULL OR target_id = $t) ORDER BY id DESC LIMIT 51").all({ b: null, t: null }));
db.close();
