import { chromium, devices } from "@playwright/test";
const port = Number(process.env.R_PORT ?? 5180);
const env = { ...process.env, R_PORT: String(port), ICON_BASE: `http://localhost:${port}` };
const server = Bun.spawn(["bun", "scripts/r-scale/serve.ts"], { env, stdin: "pipe", stdout: "inherit", stderr: "inherit" });
const base = `http://localhost:${port}`;
for (let i = 0; i < 100; i++) { try { await fetch(`${base}/api/health`); break; } catch { await Bun.sleep(100); } }
await Bun.sleep(3000);
const browser = await chromium.launch();
try {
  const context = await browser.newContext({ ...devices["Pixel 7"], serviceWorkers: "block", baseURL: base });
  const page = await context.newPage();
  await page.addInitScript(() => {
    const w = window as any; w.long = []; const ES = window.EventSource;
    (window as any).EventSource = class extends ES { constructor(u: string) { super(u); w.es = this; } };
    new PerformanceObserver((l) => { for (const e of l.getEntries()) w.long.push([Math.round(e.startTime), Math.round(e.duration)]); }).observe({ type: "longtask", buffered: true });
    // The moment when the wanted text is first painted, without asking from outside.
    const look = () => { const a = [...document.querySelectorAll("a")].find((e) => /^Jellyfin 0\b/.test(e.textContent ?? "")); if (a) { requestAnimationFrame(() => setTimeout(() => { w.shownAt = performance.now(); })); } else requestAnimationFrame(look); };
    requestAnimationFrame(look);
  });
  const cdp = await context.newCDPSession(page);
  await page.goto("/"); await page.getByLabel("Password", { exact: true }).fill("only for this measurement"); await page.getByRole("button", { name: "Log in" }).click();
  await page.waitForFunction(() => (window as any).shownAt); await page.waitForTimeout(7000);
  for (const rate of [1, 4, 6]) {
    await cdp.send("Emulation.setCPUThrottlingRate", { rate });
    for (const path of ["/", "/apps"]) {
      const times: number[] = []; let long: any;
      for (let i = 0; i < 4; i++) { await page.goto(path, { waitUntil: "commit" }); await page.waitForFunction(() => (window as any).shownAt, null, { timeout: 60000 }); times.push(Math.round(await page.evaluate(() => (window as any).shownAt))); await page.waitForTimeout(500); long = await page.evaluate(() => (window as any).long); await page.waitForTimeout(2500); }
      console.log(`x${rate} open ${path} with stored state:`, times.join(", "), "ms; long tasks of the last [start, ms]", JSON.stringify(long));
      // A message without any news.
      const beats = await page.evaluate(async () => { const out: number[] = []; for (let i = 0; i < 8; i++) { await new Promise((r) => setTimeout(r, 1500)); const s = performance.now(); (window as any).es.dispatchEvent(new Event("heartbeat")); await new Promise((r) => { const c = new MessageChannel(); c.port1.onmessage = () => r(0); setTimeout(() => c.port2.postMessage(0), 0); }); out.push(Math.round(performance.now() - s)); } return out; });
      console.log(`   heartbeat (carries nothing) keeps the page busy for`, beats.join(", "), "ms; elements", await page.evaluate(() => document.querySelectorAll("*").length));
    }
  }
} finally { await browser.close(); server.kill(); }
