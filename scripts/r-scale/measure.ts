import { chromium, devices, type Page, type CDPSession } from "@playwright/test";
const port = Number(process.env.R_PORT ?? 5180);
const rate = Number(process.env.RATE ?? 4);
const env = { ...process.env, R_PORT: String(port), ICON_BASE: `http://localhost:${port}` };
const server = Bun.spawn(["bun", "scripts/r-scale/serve.ts"], { env, stdin: "pipe", stdout: "inherit", stderr: "inherit" });
const base = `http://localhost:${port}`;
for (let i = 0; i < 100; i++) { try { await fetch(`${base}/api/health`); break; } catch { await Bun.sleep(100); } }
await Bun.sleep(3000);
const browser = await chromium.launch();
try {
  const context = await browser.newContext({ ...devices["Pixel 7"], serviceWorkers: "block", baseURL: base });
  const page = await context.newPage();
  page.on("pageerror", (e) => console.log("ERR", e.message));
  await page.addInitScript(() => {
    const w = window as any; w.stores = []; w.messages = []; w.long = [];
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) { const s = performance.now(); set.call(this, k, v); if (k === "den") w.stores.push([v.length, performance.now() - s]); };
    const stringify = JSON.stringify; w.stringifies = [];
    JSON.stringify = function (...a: any) { const s = performance.now(); const r = (stringify as any)(...a); if (r?.length > 50000) w.stringifies.push(performance.now() - s); return r; } as any;
    const ES = window.EventSource;
    (window as any).EventSource = class extends ES { constructor(u: string) { super(u); this.addEventListener("state", (e) => w.messages.push([performance.now(), e.data.length, Object.keys(JSON.parse(e.data)).join()])); } };
    new PerformanceObserver((l) => { for (const e of l.getEntries()) w.long.push(e.duration); }).observe({ type: "longtask", buffered: true });
  });
  const cdp = await context.newCDPSession(page);
  await cdp.send("Performance.enable");
  await cdp.send("Network.enable");
  await cdp.send("Emulation.setCPUThrottlingRate", { rate });
  // Chrome's "Fast 4G" preset
  const net = (on: boolean) => cdp.send("Network.emulateNetworkConditions", on ? { offline: false, latency: 165, downloadThroughput: 1.1e6, uploadThroughput: 9e4 } : { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
  await net(true);
  let t = Date.now();
  await page.goto("/", { waitUntil: "commit" });
  await page.getByLabel("Password", { exact: true }).waitFor();
  console.log("first visit: login shown after", Date.now() - t, "ms");
  await page.getByLabel("Password", { exact: true }).fill("only for this measurement");
  t = Date.now();
  await page.getByRole("button", { name: "Log in" }).click();
  await page.locator("a", { hasText: /^Jellyfin 0\b/ }).first().waitFor();
  console.log("login to tiles:", Date.now() - t, "ms");
  await page.waitForTimeout(6000);
  for (const path of ["/", "/apps"]) {
    t = Date.now();
    await page.goto(path, { waitUntil: "commit" });
    await page.locator("a", { hasText: /^Jellyfin 0\b/ }).first().waitFor();
    console.log(`return visit ${path}:`, Date.now() - t, "ms (scripts from cache, state stored)");
    await page.waitForTimeout(4000);
  }
  await net(false);
  const read = async () => new Map((await cdp.send("Performance.getMetrics")).metrics.map(({ name, value }) => [name, value]));
  async function idle(label: string, seconds = 20) {
    await page.evaluate(() => { const w = window as any; w.stores = []; w.messages = []; w.long = []; w.stringifies = []; });
    const a = await read(); await page.waitForTimeout(seconds * 1000); const b = await read();
    const d = (n: string) => (b.get(n)! - a.get(n)!) * 1000;
    const w = await page.evaluate(() => { const w = window as any; return { stores: w.stores, messages: w.messages.map((m: any) => m[2]), bytes: w.messages.reduce((s: number, m: any) => s + m[1], 0), long: w.long, stringifies: w.stringifies }; });
    const n = w.messages.length;
    w.long.sort((x: number, y: number) => x - y);
    console.log(`${label}: ${n} messages, ${Math.round(w.bytes / 1024)} KB in ${seconds} s; busy ${(d("TaskDuration") / seconds / 10).toFixed(0)}%, script ${(d("ScriptDuration") / n).toFixed(0)} ms, style+layout ${((d("LayoutDuration") + d("RecalcStyleDuration")) / n).toFixed(0)} ms per message; long tasks ${w.long.length}, median ${w.long[w.long.length >> 1] ?? 0}, worst ${w.long.at(-1) ?? 0}; stores ${w.stores.length}, chars ${w.stores[0]?.[0]}, ms ${w.stores.map((s: any) => Math.round(s[1])).join(",")}, stringify ${w.stringifies.map(Math.round).join(",")}`);
    return w.messages;
  }
  console.log("keys:", [...new Set(await idle("warm /apps"))].join(" | "));
  for (const path of ["/", "/apps", "/vms", "/storage", "/machines", "/settings", "/activity", "/apps/machine-0/jellyfin-0"]) {
    await page.goto(path); await page.waitForTimeout(4000); await idle(path, 15);
  }
  await page.goto("/apps"); await page.waitForTimeout(4000);
  await page.evaluate(() => { Object.defineProperty(document, "visibilityState", { get: () => "hidden" }); document.dispatchEvent(new Event("visibilitychange")); });
  await idle("hidden /apps", 15);
  // one app changes
  await page.goto("/apps"); await page.waitForTimeout(4000);
  await page.evaluate(() => { (window as any).long = []; (window as any).messages = []; });
  server.stdin.write("x\n"); server.stdin.flush(); await page.waitForTimeout(3000);
  console.log("one app changes:", JSON.stringify(await page.evaluate(() => ({ long: (window as any).long, m: (window as any).messages }))));
  // typing
  await page.evaluate(() => { (window as any).ev = []; new PerformanceObserver((l) => { for (const e of l.getEntries()) if (e.name === "keydown" || e.name === "input") (window as any).ev.push(Math.round(e.duration)); }).observe({ type: "event", durationThreshold: 16 } as any); });
  await page.getByLabel("Filter apps").click(); await page.keyboard.type("grafana", { delay: 200 }); await page.waitForTimeout(1500);
  console.log("typing in the filter, ms to the next paint:", await page.evaluate(() => (window as any).ev));
  // palette
  await page.goto("/"); await page.waitForTimeout(5000);
  await page.evaluate(() => { (window as any).long = []; });
  t = Date.now(); await page.getByRole("button", { name: "Search" }).last().click().catch(() => {}); await page.getByPlaceholder("Search apps").waitFor(); console.log("open search:", Date.now() - t, await page.evaluate(() => (window as any).long));
  await page.evaluate(() => { (window as any).long = []; }); await page.keyboard.type("graf", { delay: 250 }); await page.waitForTimeout(2000); console.log("typing in search:", await page.evaluate(() => (window as any).long));
} finally { await browser.close(); server.kill(); }
