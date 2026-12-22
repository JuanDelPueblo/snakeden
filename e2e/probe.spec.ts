import { expect, logIn, test, title } from "./app.ts";
for (const ms of [100, 6000]) {
  test(`search loads ${ms} ms after the network breaks`, async ({ page }) => {
    const seen: string[] = [];
    const t0 = Date.now();
    page.on("requestfailed", (r) => seen.push(`${Date.now() - t0} failed ${r.url().split("/").pop()} ${r.failure()?.errorText}`));
    page.on("requestfinished", (r) => { if (/js$/.test(r.url())) seen.push(`${Date.now() - t0} ok ${r.url().split("/").pop()}`); });
    page.on("console", (m) => seen.push(`${Date.now() - t0} ${m.text().slice(0, 200)}`));
    // Holds the timer of the search until the test says so.
    await page.addInitScript(() => {
      const real = globalThis.setTimeout;
      const w = globalThis as any;
      w.held = [];
      w.setTimeout = (f: any, d: number, ...a: any[]) => d === 1000 && !w.free ? (w.held.push(f), -1) : real(f, d, ...a);
    });
    await logIn(page);
    await page.route(/\/assets\/.*\.js$/, (route) => route.abort("connectionaborted"));
    seen.push(`${Date.now() - t0} BROKEN`);
    await page.evaluate((d) => { const w = globalThis as any; w.free = true; setTimeout(() => w.held.forEach((f: any) => f()), d); }, ms);
    const failed = page.waitForEvent("requestfailed");
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Storage" }).click();
    await failed;
    await page.unrouteAll();
    seen.push(`${Date.now() - t0} HEALED`);
    page.on("request", (r) => seen.push(`${Date.now() - t0} asks ${r.url()}`));
    const ok = await expect(title(page, "Storage")).toBeVisible().then(() => true, () => false);
    if (!ok) console.log(ms, seen.join("\n   "), "\n", (await page.locator("body").innerText()).slice(0, 600));
    expect(ok).toBe(true);
  });
}
