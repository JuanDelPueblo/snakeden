import { chromium, devices } from "@playwright/test";
const port = Number(process.env.R_PORT ?? 5180);
const env = { ...process.env, R_PORT: String(port), ICON_BASE: `http://localhost:${port}`, STATS_MS: "1200" };
const server = Bun.spawn(["bun", "scripts/r-scale/serve.ts"], { env, stdin: "pipe", stdout: "inherit", stderr: "inherit" });
const base = `http://localhost:${port}`;
for (let i = 0; i < 100; i++) { try { await fetch(`${base}/api/health`); break; } catch { await Bun.sleep(100); } }
await Bun.sleep(3000);
const rss = async () => Number((await Bun.file(`/proc/${server.pid}/status`).text()).match(/VmRSS:\s+(\d+)/)![1]) >> 10;
const browser = await chromium.launch();
try {
  const context = await browser.newContext({ ...devices["Pixel 7"], serviceWorkers: "block", baseURL: base });
  const page = await context.newPage(); const cdp = await context.newCDPSession(page); await cdp.send("Performance.enable");
  await page.addInitScript(() => { (window as any).n = 0; const ES = window.EventSource; (window as any).EventSource = class extends ES { constructor(u: string) { super(u); this.addEventListener("state", () => (window as any).n++); } }; });
  await page.goto("/"); await page.getByLabel("Password", { exact: true }).fill("only for this measurement"); await page.getByRole("button", { name: "Log in" }).click(); await page.waitForTimeout(3000);
  // login cookie for a plain client
  const cookie = (await context.cookies()).map((c) => `${c.name}=${c.value}`).join("; ");
  const reply = await fetch(`${base}/api/events`, { headers: { cookie, "accept-encoding": "gzip, br" } });
  const first = await reply.body!.getReader().read(); console.log("events: encoding", reply.headers.get("content-encoding"), "first chunk", first.value!.length);
  await page.goto("/machines"); await page.waitForTimeout(3000);
  for (let i = 0; i < 8; i++) {
    await cdp.send("HeapProfiler.collectGarbage"); const m = new Map((await cdp.send("Performance.getMetrics")).metrics.map((x) => [x.name, x.value]));
    console.log(`after ${await page.evaluate(() => (window as any).n)} messages: heap ${(m.get("JSHeapUsedSize")! / 1e6).toFixed(1)} MB, nodes ${m.get("Nodes")}, listeners ${m.get("JSEventListeners")}, server ${await rss()} MB`);
    if (i < 7) await page.waitForTimeout(40_000);
  }
} finally { await browser.close(); server.kill(); }
