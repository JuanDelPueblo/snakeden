// Throwaway: a pretend den of a given size.
import type { Database } from "bun:sqlite";
import type { App, Machine, Pool, Vm, Automation, Alert, ConfigSource } from "../../src/core/types.ts";
import type { Driver, DriverUpdate, Report, AppFiles, ProposedUpdate } from "../../src/core/drivers.ts";

export type Size = { apps: number; machines: number; pools: number; vms: number; updates: number };
export const full: Size = { apps: 300, machines: 12, pools: 40, vms: 200, updates: 30 };

const iconBase = process.env.ICON_BASE ?? "https://icons.example.com";
const names = ["Jellyfin","Immich","Paperless","Grafana","Nextcloud","Miniflux","Vaultwarden","Navidrome","Mealie","Gitea"];
export const machineId = (n: number) => `machine-${n}`;

export function world(size: Size) {
  const machines = Array.from({ length: size.machines }, (_, n) => ({ id: machineId(n), name: `Machine ${n}` }));
  const apps: App[] = Array.from({ length: size.apps }, (_, n) => {
    const m = machineId(n % size.machines);
    const slug = `${names[n % 10]!.toLowerCase()}-${n}`;
    const services = Array.from({ length: 1 + (n % 4) }, (_, s) => ({ name: ["server","database","cache","worker"][s]!, image: `ghcr.io/example/${slug}-${s}:v1.${n}.${s}`, state: "running" as const }));
    return {
      id: `${m}/${slug}`, machineId: m, name: `${names[n % 10]} ${n}`,
      description: "Keeps things in order for everyone at home",
      icon: `${iconBase}/icons/icon-192.png?${n}`,
      group: `Group ${n % 15}`,
      state: n % 60 === 7 ? "unhealthy" : "running",
      services,
      links: [{ label: "Open", url: `https://${slug}.example.com` }],
      updateAvailable: n % 10 === 0,
      actions: ["stop", "restart", "update"],
    };
  });
  const appFiles: AppFiles[] = apps.map((app) => ({ appId: app.id, files: [`example/lab@main:${app.id}/compose.yaml`], runs: "abc123" }));
  const updates: ProposedUpdate[] = Array.from({ length: size.updates }, (_, n) => {
    const app = apps[n * Math.floor(size.apps / Math.max(1, size.updates))]!;
    return { id: `example/lab#${n}`, commit: "c".repeat(40), url: `https://github.com/example/lab/pull/${n}`, changes: [{ service: "server", from: "v1", to: "v2" }], major: false, hasNotes: true, files: [`example/lab@main:${app.id}/compose.yaml`], images: { server: "x:v2" } };
  });
  const pools: Pool[] = Array.from({ length: size.pools }, (_, n) => {
    const m = machineId(n % size.machines);
    const own = apps.filter((a) => a.machineId === m).filter((_, i) => i % Math.ceil(size.pools / size.machines) === Math.floor(n / size.machines));
    return {
      id: `${m}/pool-${n}`, machineId: m, name: `pool-${n}`, condition: "healthy", usage: { usedBytes: 5e12 + n, totalBytes: 1e13 }, toleratesFailures: 1,
      disks: Array.from({ length: 6 }, (_, d) => ({ name: `sd${n}${d}`, model: "WDC WD80EFZX-68UW8N0", sizeBytes: 8e12, kind: "hdd" as const, condition: "healthy" as const, temperatureC: 35 })),
      checkedAt: "2026-12-01T03:00:00.000Z",
      contents: [...own.map((a, i) => ({ label: a.name, bytes: 1e9 * (i + 1) + n, appId: a.id })), { label: "Media", bytes: 3e12 }, { label: "Old versions (snapshots)", bytes: 4e11 }],
    };
  });
  const vms: Vm[] = Array.from({ length: size.vms }, (_, n) => ({ id: `${machineId(n % size.machines)}/vm-${n}`, machineId: machineId(n % size.machines), name: `vm-${n}`, state: n % 5 === 0 ? "stopped" : "running", cpus: 2, memoryBytes: 4e9, startsWithMachine: true, actions: n % 5 === 0 ? ["start"] : ["stop", "restart"] }));
  const automations: Automation[] = Array.from({ length: 20 }, (_, n) => ({ id: `procedure/auto-${n}`, name: `Automation ${n}`, running: false, schedule: "Every day at 04:00", nextRunAt: "2026-12-23T04:00:00Z", lastRun: { at: new Date(Date.now() - 3600_000).toISOString(), succeeded: n % 5 !== 0, problem: n % 5 ? undefined : "It failed." } }));
  return { machines, apps, appFiles, updates, pools, vms, automations };
}

export function drivers(size: Size, options: { github?: boolean; statsMs?: number } = {}) {
  const w = world(size);
  const statsMs = options.statsMs ?? 10_000;
  const facts = (n: number): DriverUpdate["machines"] => [{ id: machineId(n), online: true, capabilities: ["storage", "vms"], startedAt: "2026-12-01T00:00:00.000Z", cpuUse: Math.random() * 0.4, memory: { usedBytes: Math.round(8e9 + Math.random() * 1e9), totalBytes: 32e9 } }];
  const komodo: Driver = {
    id: "komodo", name: "Apps",
    async run(report, signal) {
      while (!signal.aborted) {
        report({
          connection: { state: "connected" }, apps: w.apps.map((a) => ({ ...a })), ...(options.github !== false && { appFiles: w.appFiles }), alerts: [],
          machines: w.machines.map(({ id }) => ({ id, online: true, capabilities: ["apps"], cpuUse: Math.random() * 0.3, memory: { usedBytes: 9e9, totalBytes: 32e9 }, disks: [{ name: "Disk", usage: { usedBytes: 1e11, totalBytes: 5e11 } }] })),
          automations: w.automations,
        });
        await Bun.sleep(30_000);
      }
    },
  };
  // These methods are never called here.
  Object.assign(komodo, { changeApp: async () => {}, checkFiles: async () => {}, appLogs: async function* () {}, runAutomation: async () => {}, checkConfig: async () => {}, applyConfig: async () => {} });
  const nas: Driver[] = w.machines.map(({ id, name }, n) => ({
    id: `truenas:${id}`, name: `Storage on ${name}`,
    async run(report: Report, signal: AbortSignal) {
      await Bun.sleep((n * statsMs) / size.machines);
      const readAll = () => { report({ pools: w.pools.filter((p) => p.machineId === id).map((p) => ({ ...p, usage: { ...p.usage, usedBytes: p.usage.usedBytes + Math.round(Math.random() * 1e6) } })) }); report({ vms: w.vms.filter((v) => v.machineId === id) }); };
      report({ connection: { state: "connected" }, machines: facts(n) });
      readAll();
      let k = 0;
      while (!signal.aborted) { await Bun.sleep(statsMs); report({ machines: facts(n) }); if (++k % 30 === 0) readAll(); }
    },
    changeVm: async () => {},
  }) as Driver);
  const github: Driver = { id: "github", name: "New versions", async run(report, signal) { while (!signal.aborted) { report({ connection: { state: "connected" }, updates: w.updates }); await Bun.sleep(300_000); } } };
  Object.assign(github, { acceptUpdate: async () => {}, updateArrived() {}, updateNotes() {}, readFiles: async () => [], saveSettings: async () => "", findSettings: async () => undefined, checkSettings: async () => {} });
  return { machines: w.machines, world: w, drivers: [komodo, ...nas, ...(options.github === false ? [] : [github])] };
}

export function fillHistory(database: Database, count: number) {
  const insert = database.query(`INSERT INTO operations (id, target_kind, target_id, status, operation) VALUES ($id, $kind, $targetId, $status, $operation)`);
  database.transaction(() => {
    let at = Date.now() - 1000;
    for (let i = 0; i < count; i++) {
      at -= 600_000 + (i % 7) * 60_000;
      const app = i % 300; const failed = i % 97 === 0;
      const id = Bun.randomUUIDv7("hex", at); const targetId = `machine-${app % 12}/app-${app}`;
      insert.run({ id, kind: "app", targetId, status: failed ? "failed" : "succeeded", operation: JSON.stringify({ id, action: "restart", title: `Restart App ${app}`, target: { kind: "app", id: targetId, name: `App ${app}` }, status: failed ? "failed" : "succeeded", steps: [{ title: "Stopping", status: "succeeded" }, { title: "Starting", status: "succeeded" }, { title: "Waiting until it's healthy", status: failed ? "failed" : "succeeded" }], startedAt: new Date(at).toISOString(), finishedAt: new Date(at + 9000).toISOString() }) });
    }
  })();
}
export function fillInbox(database: Database, count: number) {
  const insert = database.query(`INSERT INTO notifications (key, source, at, read, content) VALUES (?, ?, ?, ?, ?)`);
  database.transaction(() => {
    for (let i = count; i > 0; i--) insert.run(`topic:lab ${i}`, "topic:lab", Date.now() - i * 1_800_000, i > 40 ? 1 : 0, JSON.stringify({ level: "info", title: `Message ${i}`, text: "Something happened on a machine and here is a line about it" }));
  })();
}
