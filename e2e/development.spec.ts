import { expect, logIn, test } from "./app.ts";

test("the page of all shared components fits a phone", async ({ page }) => {
  await page.setViewportSize({ width: 412, height: 839 });
  await logIn(page, "/dev/components");
  const extra = await page.evaluate(
    () => document.documentElement.scrollWidth - innerWidth,
  );
  expect(extra).toBeLessThanOrEqual(0);
});
