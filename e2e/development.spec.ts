import { expect, logIn, test } from "./app.ts";
import { check } from "./axe.ts";

test("the page of all shared components fits a phone", async ({ page }) => {
  await page.setViewportSize({ width: 412, height: 839 });
  await logIn(page, "/dev/components");
  await expect(
    page.getByRole("heading", { level: 1, name: "Components" }),
  ).toBeVisible();
  const extra = await page.evaluate(
    () => document.documentElement.scrollWidth - innerWidth,
  );
  expect(extra).toBeLessThanOrEqual(0);
});

for (const theme of ["light", "dark"] as const) {
  test.describe(`in the ${theme} theme`, () => {
    test.use({ colorScheme: theme, reducedMotion: "reduce" });

    test("shared components and hovered buttons are readable", async ({
      page,
    }) => {
      await logIn(page, "/dev/components");
      await expect(
        page.getByRole("heading", { level: 1, name: "Components" }),
      ).toBeVisible();
      await check(page, "all components");
      for (const name of ["Default", "Destructive"]) {
        await page.getByRole("button", { name, exact: true }).hover();
        await check(page, `${name} button on hover`);
      }
    });
  });
}
