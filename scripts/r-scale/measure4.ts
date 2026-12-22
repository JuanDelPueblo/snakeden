import { chromium, devices } from "@playwright/test";
const env = { ...process.env, R_PORT: "5180", ICON_BASE: "http://localhost:5180" };
const server = Bun.spawn(["bun", "scripts/r-scale/serve.ts"], { env, stdin: "pipe", stdout: "ignore", stderr: "inherit" });
const base = "http://localhost:5180";
for (let i = 0; i < 100; i++) { try { await fetch(`${base}/api/health`); break; } catch { await Bun.sleep(100); } }
await Bun.sleep(3000);
const browser = await chromium.launch();
try {
  const context = await browser.newContext({ ...devices["Pixel 7"], serviceWorkers: "block", baseURL: base });
  const page = await context.newPage(); const cdp = await context.newCDPSession(page);
  await page.goto("/settings"); await page.getByLabel("Password", { exact: true }).fill("only for this measurement"); await page.getByRole("button", { name: "Log in" }).click(); await page.waitForTimeout(5000);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  await page.evaluate(() => { const w = window as any; w.ev = []; new PerformanceObserver((l) => { for (const e of l.getEntries() as any) w.ev.push([e.name, Math.round(e.duration)]); }).observe({ type: "event", durationThreshold: 16 } as any); });
  for (let i = 0; i < 4; i++) {
    await page.evaluate(() => { (window as any).ev = []; });
    const ms = await page.evaluate(async () => { const b = [...document.querySelectorAll<HTMLElement>("header button")].filter((x) => x.offsetParent).at(-1)!; const s = performance.now(); b.click(); await new Promise<void>((r) => { const f = () => document.querySelector("[cmdk-item]") ? requestAnimationFrame(() => setTimeout(r)) : requestAnimationFrame(f); f(); }); return Math.round(performance.now() - s); });
    await page.waitForTimeout(1000); await page.keyboard.type("graf", { delay: 800 }); await page.waitForTimeout(1000);
    const keys = await page.evaluate(() => (window as any).ev.filter((e: any) => e[0] === "keydown").map((e: any) => e[1]));
    console.log(`search opens in ${ms} ms, ${await page.evaluate(() => document.querySelectorAll("[cmdk-item]").length)} entries left, keys to picture ${keys}`);
    await page.keyboard.press("Escape"); await page.waitForTimeout(1500);
  }
} finally { await browser.close(); server.kill(); }
