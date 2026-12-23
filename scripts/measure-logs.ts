// Measures how smooth the log view stays while an app writes a lot. It builds the app, serves the sample
// system with a noisy log, opens that log in a browser and prints what the browser took.
//
//   bun scripts/measure-logs.ts [lines per second]
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type CDPSession,
  chromium,
  devices,
  type Page,
} from "@playwright/test";
import type { AppsDriver } from "../src/core/drivers.ts";
import { readSettings } from "../src/core/settings.ts";
import type { LogLine } from "../src/core/types.ts";
import { builtApp } from "../src/core/web-files.ts";
import { sampleHomelab } from "../src/drivers/sample/index.ts";
import { mostLines } from "../src/features/apps/log-buffer.ts";
import { start } from "../src/start.ts";

const perSecond = Number(process.argv[2] ?? 500);
const batchesPerSecond = 10;
const seconds = 5;
const password = "only for this measurement";

const texts = [
  'GET /api/items?page=2 200 in 12 ms from "192.0.2.14"',
  "ERROR Couldn't read the file, trying again in 5 s",
  `WARN  Slow query took 1204 ms: SELECT ${"column, ".repeat(30)} FROM items`,
  "\u001b[32minfo\u001b[0m Checked 1284 files, 0 changed",
];
const service = (n: number) => ["web", "database", "cache"][n % 3]!;
const line = (n: number): LogLine => ({
  at: new Date(Date.UTC(2026, 0, 1) + n * 2).toISOString(),
  service: service(n),
  stream: "stdout",
  text: `${n} ${texts[n % texts.length]}`,
});
const lines = (from: number, count: number) =>
  Array.from({ length: count }, (_, index) => line(from + index));

async function* noisyLog(
  _appId: string,
  asked: number,
  signal: AbortSignal,
): AsyncGenerator<LogLine[]> {
  yield lines(0, asked);
  let next = asked;
  // Fills the page at once, so that the measurement runs with as many lines as it ever holds.
  yield lines(next, mostLines);
  next += mostLines;
  const batch = Math.round(perSecond / batchesPerSecond);
  while (!signal.aborted) {
    await Bun.sleep(1000 / batchesPerSecond);
    yield lines(next, batch);
    next += batch;
  }
}

type Measured = {
  /** Between two pictures on screen, in milliseconds. */
  medianFrame: number;
  slowFrame: number;
  worstFrame: number;
  /** The share of the time in which the page was busy. */
  busy: number;
  megabytes: number;
  lines: number;
};

async function measure(
  page: Page,
  session: CDPSession,
  meanwhile: () => Promise<void> = async () => {},
): Promise<Measured> {
  const read = async () => {
    const { metrics } = await session.send("Performance.getMetrics");
    return new Map(metrics.map(({ name, value }) => [name, value]));
  };
  const before = await read();
  const frames = page.evaluate(
    (ms) =>
      new Promise<number[]>((resolve) => {
        const gaps: number[] = [];
        const begin = performance.now();
        let last = begin;
        const next = (now: number) => {
          gaps.push(now - last);
          last = now;
          if (now - begin < ms) requestAnimationFrame(next);
          else resolve(gaps.slice(1).sort((a, b) => a - b));
        };
        requestAnimationFrame(next);
      }),
    seconds * 1000,
  );
  await meanwhile();
  const gaps = await frames;
  const after = await read();
  const spent = (name: string) => after.get(name)! - before.get(name)!;
  await session.send("HeapProfiler.collectGarbage");
  return {
    medianFrame: gaps[Math.floor(gaps.length * 0.5)]!,
    slowFrame: gaps[Math.floor(gaps.length * 0.95)]!,
    worstFrame: gaps.at(-1)!,
    busy: spent("TaskDuration") / spent("Timestamp"),
    megabytes: (await read()).get("JSHeapUsedSize")! / 1e6,
    lines: await page.locator("[data-key]").count(),
  };
}

const folder = await mkdtemp(join(tmpdir(), "snakeden-"));
await Bun.$`bun run build`.quiet();
const port = 4590;
const den = start(
  readSettings({
    PORT: String(port),
    DEN_URL: `http://localhost:${port}`,
    DEN_PASSWORD: password,
    DEN_SESSION_KEY: crypto.randomUUID(),
    DEN_DATA: folder,
    SAMPLE: "homelab",
  }),
  () => {
    const { machines, drivers, care } = sampleHomelab("homelab");
    const [apps, ...others] = drivers as [AppsDriver, ...AppsDriver[]];
    return {
      machines,
      care,
      drivers: [Object.assign(apps, { appLogs: noisyLog }), ...others],
    };
  },
  await builtApp(join(import.meta.dir, "../dist/web")),
);
const browser = await chromium.launch();

const rows: Record<string, Record<string, string | number>> = {};
try {
  for (const [device, options, slowdown] of [
    ["Desktop", { viewport: { width: 1440, height: 900 } }, 1],
    ["Phone", devices["Pixel 7"], 4],
  ] as const) {
    const context = await browser.newContext({
      ...options,
      baseURL: den.server.url.origin.replace(/\/\/[^:]+/, "//localhost"),
    });
    const page = await context.newPage();
    await page.goto("/apps/home-server/immich");
    await page.getByLabel("Password", { exact: true }).fill(password);
    await page.getByRole("button", { name: "Log in" }).click();
    const session = await context.newCDPSession(page);
    await session.send("Performance.enable");
    // A phone's processor is several times slower than this computer's.
    await session.send("Emulation.setCPUThrottlingRate", { rate: slowdown });
    await page.getByRole("button", { name: "Show logs" }).click();
    await page
      .getByText("Only the newest 5,000")
      .waitFor({ state: "attached" });
    await page.waitForTimeout(1000);

    const log = page.getByRole("region", { name: "Log lines" });
    const results = {
      following: await measure(page, session),
      "scrolling back": await measure(page, session, async () => {
        await log.hover();
        for (let step = 0; step < seconds * 8; step++) {
          await page.mouse.wheel(0, -400).catch(() => {});
          await page.waitForTimeout(60);
        }
      }),
      searching: await measure(page, session, async () => {
        await page.getByLabel("Search the logs").fill("couldn't");
        await page.waitForTimeout(800);
        for (let step = 0; step < 5; step++) {
          await page.getByRole("button", { name: "Older match" }).click();
          await page.waitForTimeout(200);
        }
      }),
    };
    for (const [what, result] of Object.entries(results)) {
      rows[`${device}, ${what}`] = {
        "median frame (ms)": Math.round(result.medianFrame),
        "95% within (ms)": Math.round(result.slowFrame),
        "worst (ms)": Math.round(result.worstFrame),
        "busy (%)": Math.round(result.busy * 100),
        "memory (MB)": Math.round(result.megabytes),
        lines: result.lines,
      };
    }
    await context.close();
  }
} finally {
  await browser.close();
  await den.stop();
  await rm(folder, { recursive: true, force: true });
}
console.log(`${perSecond} new lines per second`);
console.table(rows);
