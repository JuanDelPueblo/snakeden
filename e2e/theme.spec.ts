import type { Page } from "@playwright/test";
import { expect, logIn, test } from "./app.ts";

async function expectDark(page: Page) {
  const root = page.locator("html");
  await expect(root).toHaveCSS("color-scheme", "dark");
  await expect(root).not.toHaveClass(/\b(?:dark|light)\b/);
  await expect(page.locator('meta[name="color-scheme"]')).toHaveAttribute(
    "content",
    "dark",
  );
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute(
    "content",
    "#0d110f",
  );
}

test("the app stays dark with a light device and an old light choice", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.addInitScript(() => localStorage.setItem("theme", "light"));

  await page.goto("/");
  await expect(
    page
      .getByRole("main")
      .getByRole("heading", { level: 1, name: "Log in to SnakeDen" }),
  ).toBeVisible();
  await expectDark(page);

  await logIn(page, "/settings");
  await expect(
    page.getByRole("region", { name: "Device", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("group", { name: "Theme" })).toHaveCount(0);
  await expectDark(page);

  await page.emulateMedia({ colorScheme: "dark" });
  await expectDark(page);
  await page.emulateMedia({ colorScheme: "light" });
  await expectDark(page);

  await page.reload();
  await expect(
    page.getByRole("heading", { level: 1, name: "Settings" }),
  ).toBeVisible();
  await expect(page.getByRole("group", { name: "Theme" })).toHaveCount(0);
  await expectDark(page);
});
