import { test as base, expect, type Page } from "@playwright/test";

export { expect };

/** Tests don't depend on other sites, and the app has to look right without its pictures anyway. */
export const test = base.extend({
  context: async ({ context }, use) => {
    await context.route(/^https:/, (route) => route.abort());
    await use(context);
  },
});

export async function logIn(page: Page, path = "/") {
  await page.goto(path);
  await page.getByLabel("Password", { exact: true }).fill("snakeden-sample");
  await page.getByRole("button", { name: "Log in" }).click();
  await expect(page.getByRole("heading", { level: 1 })).not.toHaveText(
    "Log in to SnakeDen",
  );
}

export const title = (page: Page, name: string) =>
  page.getByRole("heading", { level: 1, name, exact: true });
