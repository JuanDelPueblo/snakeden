import { LiveState } from "../../src/core/state.ts";
import { drivers } from "./big.ts";
for (const apps of [50, 100, 200, 300]) for (const updates of [0, 10]) {
  const { machines, drivers: list, world: w } = drivers({ apps, machines: 12, pools: 40, vms: 200, updates });
  const state = new LiveState(machines, list);
  state.report("github", { connection: { state: "connected" }, updates: w.updates });
  let owners = 0; const o = (state as any).ownersOfFiles; (state as any).ownersOfFiles = function () { owners++; return o.call(this); };
  const t: number[] = [];
  for (let i = 0; i < 12; i++) { owners = 0; const s = performance.now(); state.report("komodo", { apps: w.apps, appFiles: w.appFiles }); t.push(performance.now() - s); }
  t.sort((a, b) => a - b);
  console.log(`${apps} apps, ${updates} proposed versions: best ${t[0]!.toFixed(0)} ms, median ${t[6]!.toFixed(0)} ms, ownersOfFiles called ${owners} times`);
}
