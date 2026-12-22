import { chromium, devices } from "@playwright/test";
const port = 5180; const rate = Number(process.env.RATE ?? 4);
const env = { ...process.env, R_PORT: String(port), ICON_BASE: `http://localhost:${port}` };
const server = Bun.spawn(["bun", "scripts/r-scale/serve.ts"], { env, stdin: "pipe", stdout: "inherit", stderr: "inherit" });
const base = `http://localhost:${port}`;
for (let i = 0; i < 100; i++) { try { await fetch(`${base}/api/health`); break; } catch { await Bun.sleep(100); } }
await Bun.sleep(3000);
// The longest wait for a plain answer while the den takes in its reports.
let worst = 0; const waits: number[] = []; const probe = setInterval(async () => { const s = performance.now(); await fetch(`${base}/api/health`).catch(() => {}); const d = performance.now() - s; if (d > 100) waits.push(Math.round(d)); worst = Math.max(worst, d); }, 50);
const browser = await chromium.launch();
try {
  const context = await browser.newContext({ ...devices["Pixel 7"], serviceWorkers: "block", baseURL: base });
  const page = await context.newPage(); const cdp = await context.newCDPSession(page);
  await page.addInitScript(() => { const w = window as any; w.ev = []; new PerformanceObserver((l) => { for (const e of l.getEntries() as any) if (["keydown", "input", "click", "pointerup"].includes(e.name)) w.ev.push([e.name, Math.round(e.duration)]); }).observe({ type: "event", durationThreshold: 16 } as any); });
  await page.goto("/"); await page.getByLabel("Password", { exact: true }).fill("only for this measurement"); await page.getByRole("button", { name: "Log in" }).click();
  await page.locator("a", { hasText: /^Jellyfin 0\b/ }).waitFor(); await page.waitForTimeout(6000);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate });
  const taps: number[] = [];
  for (let i = 0; i < 5; i++) {
    taps.push(Math.round(await page.evaluate(async () => { const link = [...document.querySelectorAll<HTMLAnchorElement>("nav a")].find((a) => a.getAttribute("href") === "/apps" && a.offsetParent)!; const s = performance.now(); link.click(); await new Promise<void>((r) => { const f = () => document.querySelector('ul[aria-label="Apps"]') ? requestAnimationFrame(() => setTimeout(r)) : requestAnimationFrame(f); f(); }); return performance.now() - s; })));
    await page.waitForTimeout(1500); await page.locator('nav a[href="/"]:visible').first().click(); await page.waitForTimeout(2500);
  }
  console.log(`x${rate} tap on Apps until the list is there:`, taps.join(", "), "ms");
  await page.locator('nav a[href="/apps"]:visible').first().click(); await page.waitForTimeout(3000);
  await page.getByLabel("Filter apps").click(); await page.waitForTimeout(1000);
  for (const word of ["graf", "nex", "mea"]) {
    await page.getByLabel("Filter apps").fill(""); await page.waitForTimeout(2500); await page.evaluate(() => { (window as any).ev = []; });
    await page.keyboard.type(word, { delay: 700 }); await page.waitForTimeout(2000);
    console.log(`typing "${word}" in the filter, from each key to the next picture:`, JSON.stringify((await page.evaluate(() => (window as any).ev)).filter((e: any) => e[0] === "keydown").map((e: any) => e[1])));
  }
  await page.waitForTimeout(35_000);
  console.log("GET /api/health while idle: waits over 100 ms", waits.join(", "), "worst", Math.round(worst));
} finally { clearInterval(probe); await browser.close(); server.kill(); }
