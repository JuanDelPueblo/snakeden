import { Database } from "bun:sqlite";
import { expect, setSystemTime, test } from "bun:test";
import { migrate } from "../src/core/database.ts";
import { Problem } from "../src/core/drivers.ts";
import { Operations } from "../src/core/operations.ts";
import { LiveState } from "../src/core/state.ts";
import type { Alert, Automation } from "../src/core/types.ts";
import { Inbox, type Entry } from "../src/features/notifications/inbox.ts";
import { Watcher } from "../src/features/notifications/watcher.ts";

let seed = Number(process.env.SEED ?? 1);
const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let x = Math.imul(seed ^ (seed >>> 15), 1 | seed); x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x; return ((x ^ (x >>> 14)) >>> 0) / 4294967296; };
const chance = (p: number) => rnd() < p;
const S = 1000, M = 60 * S, H = 60 * M;
const perDay = Number(process.env.MSGS ?? 3000);

test("a week", async () => {
  const db = new Database(":memory:", { strict: true });
  migrate(db);
  let t = Date.parse("2026-12-01T00:00:00Z");
  setSystemTime(new Date(t));
  const pushes: { t: number; key: string; title: string; quiet: boolean }[] = [];
  let revision = 0, changes = 0;
  const driver = (id: string) => ({ id, name: id, run: async () => {}, changeApp: async () => {}, runAutomation: async () => {} }) as any;
  let state!: LiveState, ops!: Operations, inbox!: Inbox, watcher!: Watcher;
  let running: { id: string; end: number; fail: boolean; go: PromiseWithResolvers<void> }[] = [];
  const alerts = new Map<string, Alert & { end: number }>();
  let online = true, backAt = 0;
  const autos = new Map<string, Automation>([["backup", { id: "backup", name: "Backup", running: false }], ["clean", { id: "clean", name: "Clean", running: false }]]);
  const report = () => {
    state.report("komodo", { connection: { state: "connected" }, machines: [{ id: "home", online }], apps: Array.from({ length: 30 }, (_, i) => ({ id: `home/a${i}`, machineId: "home", name: `a${i}`, state: "running", services: [], links: [], updateAvailable: false, actions: ["restart"] })) as any, alerts: [...alerts.values()].map(({ end: _, ...a }) => a), automations: [...autos.values()].map((a) => ({ ...a })) });
  };
  const boot = () => {
    running = [];
    state = new LiveState([{ id: "home", name: "Home server" }], [driver("komodo")]);
    ops = new Operations(db, state);
    inbox = new Inbox(db, { changed: (c) => { revision = c.revision; changes++; }, push: (e: Entry, quiet) => pushes.push({ t, key: e.key, title: e.title, quiet }) });
    watcher = new Watcher(inbox, (id) => ops.page({ targetId: id, targetKind: "automation" }).operations);
    report();
  };
  boot();
  const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
  const facts = { opFails: 0, opLong: 0, autoFails: 0, alertsLong: 0, restarts: 0 };
  let jumps = 0, idle = 0, idleChanges = 0, msg = 0;
  const idleBy: Record<string, number> = {};
  const start = (kind: "app" | "automation", id: string, ms: number, fail: boolean) => {
    const go = Promise.withResolvers<void>();
    try {
      const o = ops.start({ title: `Do ${id}`, action: "restart", target: { kind, id, name: id }, timeoutMs: 2 ** 31 - 1 }, async (p) => { p.step("x"); await go.promise; if (fail) throw new Problem("no"); });
      running.push({ id: o.id, end: t + ms, fail, go });
      return true;
    } catch { return false; }
  };
  for (let i = 0; i < (7 * 24 * H) / (5 * S); i++) {
    t += 5 * S; setSystemTime(new Date(t));
    let events = 0;
    const did = (n = 1) => { events += n; };
    for (const r of running.filter((r) => r.end <= t)) { r.go.resolve(); did(); }
    running = running.filter((r) => r.end > t);
    await flush();
    if (chance(5 / 1440 / 12 * 2)) { start("app", `home/a${Math.floor(rnd() * 30)}`, rnd() * 5 * M, chance(0.3)); did(); }
    if (chance(3 / 17280)) { start("automation", "backup", 10 * H * rnd(), chance(0.3)); did(); }
    if (chance(2 / 17280)) { autos.get("clean")!.lastRun = { at: new Date(t).toISOString(), succeeded: false, problem: "x" }; facts.autoFails++; did(); }
    if (chance(10 / 17280)) { const id = `al${i}`; alerts.set(id, { id, source: "komodo", level: chance(0.3) ? "critical" : "warning", title: id, since: new Date(t).toISOString(), end: t + rnd() * 2 * H }); did(); }
    for (const [id, a] of alerts) if (a.end <= t) { alerts.delete(id); did(); }
    if (online && chance(1 / 17280)) { online = false; backAt = t + rnd() * H; did(); }
    if (!online && backAt <= t) { online = true; did(); }
    if (chance(perDay / 17280)) { inbox.save({ key: `topic:x m${msg++}`, source: "topic:x", at: t, level: "info", title: "m" } as any, "none", false); }
    if (chance(1 / 17280)) { facts.restarts++; boot(); did(); }
    report();
    const before = changes;
    watcher.look(state.read(), t);
    if (changes > before && events === 0) { idle++; const last = db.query('SELECT key FROM notifications ORDER BY id DESC LIMIT 1').get() as any; const k = String(last?.key).split(':')[0]!; idleBy[k] = (idleBy[k] ?? 0) + 1; }
    if (process.env.CLOCK && chance(1 / 17280)) { t += Math.round((rnd() - 0.5) * 2 * 26 * H); jumps++; }
  }
  const byKey = new Map<string, number>();
  for (const p of pushes) if (!p.quiet) byKey.set(p.key, (byKey.get(p.key) ?? 0) + 1);
  const repeated = [...byKey].filter(([k, n]) => n > 1 && !k.startsWith("machine") && !k.startsWith("automation"));
  console.log("jumps", jumps, facts, "pushes", pushes.length, "looks that changed the inbox without news in the same 5 s:", idle, "of", (7 * 24 * H) / (5 * S));
  console.log("by newest entry", idleBy, "revision bumps", changes); console.log("pushed loudly more than once:", repeated.length, repeated.slice(0, 5));
  const autoPush = pushes.filter((p) => p.key === "automation:clean").length;
  console.log("failed runs", facts.autoFails, "pushes about them", autoPush);
  const running_ = db.query("SELECT count(*) n FROM operations WHERE status='running'").get();
  console.log("rows running", running_, "really", running.length);
  const interrupted = db.query("SELECT id, operation FROM operations WHERE status='interrupted'").all() as any[];
  console.log("interrupted", interrupted.length, "told", interrupted.filter((r) => byKey.has(`operation:${r.id}`)).length);
  console.log("open problems left", inbox.openProblems().map((e) => e.key), "live alerts", [...alerts.keys()], "online", online);
  setSystemTime();
}, 600000);
