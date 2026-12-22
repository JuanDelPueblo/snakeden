import type { Page } from "@playwright/test";
import type { LogLine } from "../src/core/types.ts";
import { expect, logIn, speakForDen, test, title } from "./app.ts";

const path = "/apps/home-server/grafana";
const logs = "/api/apps/logs";
const box = (page: Page) => page.getByRole("region", { name: "Log lines" });

const line = (n: number, more: Partial<LogLine> = {}): LogLine => ({
  at: new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString(),
  service: n % 2 ? "metrics" : "grafana",
  stream: "stdout",
  text: `This is line ${n}.`,
  ...more,
});
const lines = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, index) => line(from + index));

/** Opens the logs of Grafana and leaves it to the test what is in them. */
async function openLogs(page: Page, first: LogLine[]) {
  const say = await speakForDen(page);
  // Never answered, so nothing but the test writes lines.
  await page.route(`**${logs}*`, () => {});
  await logIn(page, path);
  await page.getByRole("button", { name: "Show logs" }).click();
  await expect(box(page)).toBeVisible();
  await say(logs, "lines", first);
  return say;
}

test.describe("with the den", () => {
  test("logs open next to the page or over it, and the connection closes with them", async ({
    page,
    isMobile,
  }) => {
    await logIn(page, path);
    await page.getByRole("button", { name: "Show logs" }).click();
    await expect(box(page)).toContainText("Scheduled job finished");
    await expect(page.getByText("Live")).toBeVisible();
    const closed = page.waitForEvent("requestfailed", (request) =>
      request.url().includes(logs),
    );
    if (isMobile) {
      const { height } = page.viewportSize()!;
      const sheet = page.getByRole("dialog", { name: "Grafana logs" });
      await expect
        .poll(async () => (await sheet.boundingBox())?.height)
        .toBe(height);
      await page.goBack();
    } else {
      // The page still works.
      await page.getByRole("button", { name: "Restart app" }).click();
      await page.getByRole("button", { name: "Cancel" }).click();
      await page.getByRole("button", { name: "Close logs" }).click();
    }
    await closed;
    await expect(box(page)).toBeHidden();
    await expect(title(page, "Grafana")).toBeVisible();
    await expect(page).toHaveURL(/\/grafana$/);
  });
});

test("logs follow the end, hold still for a reader and jump back", async ({
  page,
}) => {
  const say = await openLogs(page, lines(0, 1000));
  await expect(page.getByText("This is line 999.")).toBeInViewport();
  await say(logs, "lines", lines(1000, 1500));
  await expect(page.getByText("This is line 1499.")).toBeInViewport();

  await box(page).evaluate((element) => {
    element.scrollTop -= 3000;
  });
  const jump = page.getByRole("button", { name: "Jump to newest" });
  await expect(jump).toBeVisible();
  /** The first line in view, and where it is. */
  const place = () =>
    box(page).evaluate((element) => {
      const { top } = element.getBoundingClientRect();
      for (const row of element.querySelectorAll("[data-key]")) {
        const at = row.getBoundingClientRect().top;
        if (at >= top) return [row.textContent, Math.round(at)];
      }
      return undefined;
    });
  // The place settles once the lines around it have been drawn.
  await expect
    .poll(async () => {
      const before = JSON.stringify(await place());
      await page.waitForTimeout(100);
      return before === JSON.stringify(await place());
    })
    .toBe(true);
  const before = await place();
  // More than fits, so the lines in view would be dropped if they weren't held.
  for (let n = 1500; n < 9500; n += 1000) {
    await say(logs, "lines", lines(n, n + 1000));
  }
  await expect(
    page.getByRole("button", { name: "8,000 new lines" }),
  ).toBeVisible();
  expect(await place()).toEqual(before);

  await page.getByRole("button", { name: "8,000 new lines" }).click();
  await expect(page.getByText("This is line 9499.")).toBeInViewport();
  await expect(
    page.getByText("Only the newest 5,000 lines stay here."),
  ).toBeAttached();
  await say(logs, "lines", lines(9500, 9501));
  // On a busy computer, looking through 5,000 lines takes the test longer than the app.
  await expect(page.getByText("This is line 9500.")).toBeInViewport({
    timeout: 15_000,
  });
});

test("a small scroll up is enough to hold the logs while lines stream in", async ({
  page,
}) => {
  const say = await openLogs(page, lines(0, 1000));
  await expect(page.getByText("This is line 999.")).toBeInViewport();
  await box(page).hover();
  let next = 1000;
  for (let step = 0; step < 8; step += 1) {
    await page.mouse.wheel(0, -2);
    await say(logs, "lines", lines(next, next + 10));
    next += 10;
    // New lines are drawn five times per second.
    await page.waitForTimeout(50);
  }
  await expect(page.getByRole("button", { name: /new lines$/ })).toBeVisible();
  await expect(page.getByText(`This is line ${next - 1}.`)).toHaveCount(0);
});

test("a new connection repeats no line", async ({ page }) => {
  const say = await openLogs(page, lines(0, 30));
  await say(logs, "error");
  await expect(page.getByText("Not connected. Trying again.")).toBeVisible();
  // The page opens a new stream by itself. It starts with the last lines again.
  await expect
    .poll(async () => {
      await say(logs, "lines", lines(10, 40));
      return page.getByText("This is line 39.").count();
    })
    .toBe(1);
  await expect(page.getByText("Live")).toBeVisible();
  await expect(box(page).locator("[data-key]")).toHaveCount(40);
});

test("the logs notice that the device is offline and go on afterwards", async ({
  page,
  context,
}) => {
  await logIn(page, path);
  await page.getByRole("button", { name: "Show logs" }).click();
  await expect(page.getByText("Live")).toBeVisible();
  await context.setOffline(true);
  await expect(page.getByText("Not connected. Trying again.")).toBeVisible();
  await context.setOffline(false);
  await expect(page.getByText("Live")).toBeVisible();
  // Every line of the sample has its own time, so a repeated one would show.
  const times = await box(page)
    .locator("time")
    .evaluateAll((all) => all.map((one) => (one as HTMLTimeElement).dateTime));
  expect(times.length).toBeGreaterThan(999);
  expect(new Set(times).size).toBe(times.length);
});

test("a search walks through the matches or hides everything else", async ({
  page,
}) => {
  const text = "ERROR The disk is full";
  await openLogs(
    page,
    lines(0, 900).map((one, n) => (n % 300 === 7 ? { ...one, text } : one)),
  );
  const search = page.getByRole("textbox", { name: "Search the logs" });
  await search.fill("disk IS");
  await expect(page.getByText("3 of 3")).toBeVisible();
  const current = box(page).locator("[data-current]");
  await expect(current.locator("mark")).toHaveText("disk is");
  await expect(current).toBeInViewport();

  await search.press("Enter");
  await expect(page.getByText("2 of 3")).toBeVisible();
  await expect(current).toBeInViewport();
  await page.getByRole("button", { name: "Newer match" }).click();
  await page.getByRole("button", { name: "Newer match" }).click();
  await expect(page.getByText("1 of 3")).toBeVisible();
  await expect(current).toBeInViewport();

  await page.getByRole("button", { name: "Only matches" }).click();
  await expect(box(page).locator("[data-key]")).toHaveCount(3);
  await expect(box(page).getByRole("img", { name: "Error" })).toHaveCount(3);
  await search.press("Escape");
  await expect(search).toHaveValue("");
  await expect(box(page)).toBeVisible();
});

test("one service can be shown alone, copied and downloaded", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await openLogs(page, lines(0, 4));
  await page.getByRole("button", { name: "Service: all" }).click();
  await page.getByRole("menuitemradio", { name: "metrics" }).click();
  await expect(box(page).locator("[data-key]")).toHaveCount(2);

  const wanted =
    "2026-01-01T00:00:01.000Z  metrics  This is line 1.\n" +
    "2026-01-01T00:00:03.000Z  metrics  This is line 3.";
  const more = page.getByRole("button", { name: "More for the logs" });
  await more.click();
  await page.getByRole("menuitem", { name: "Copy these lines" }).click();
  await expect(page.getByText("2 lines copied")).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    wanted,
  );
  await more.click();
  const download = page.waitForEvent("download");
  await page.getByRole("menuitem", { name: "Download these lines" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toMatch(/^home-server-grafana-.+\.log$/);
  const chunks = await (await file.createReadStream()).toArray();
  expect(Buffer.concat(chunks).toString()).toBe(`${wanted}\n`);
});

test.describe("in another time zone", () => {
  test.use({ timezoneId: "Asia/Tokyo" });

  test("times are local, and text is only ever text", async ({ page }) => {
    await openLogs(page, [
      line(0, {
        text: "\u001b[31m<img src=x onerror=alert(1)>\u001b[0m\u0007",
      }),
      line(1, { text: "<script>alert(1)</script> \u202egnp.exe" }),
    ]);
    const rows = box(page).locator("[data-key]");
    await expect(rows.nth(0)).toContainText("09:00:00");
    await expect(rows.nth(0)).toContainText("<img src=x onerror=alert(1)>");
    await expect(rows.nth(1)).toContainText(
      "<script>alert(1)</script> gnp.exe",
    );
    await expect(rows.locator("img, script")).toHaveCount(0);
  });
});

test("a message shows up over the logs", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await openLogs(page, lines(0, 4));
  await page.getByRole("button", { name: "More for the logs" }).click();
  await page.getByRole("menuitem", { name: "Copy all lines" }).click();
  // Playwright refuses to click what is covered.
  await page.getByLabel("Close message").click({ timeout: 3000 });
  await expect(page.getByText("4 lines copied")).toBeHidden();
  await expect(box(page)).toBeVisible();
});
