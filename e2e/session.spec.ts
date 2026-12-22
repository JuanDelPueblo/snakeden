import { expect, logIn, test, title } from "./app.ts";

test("a wrong password is explained and the right one opens the page", async ({
  page,
}) => {
  await page.goto("/apps");
  const password = page.getByLabel("Password", { exact: true });
  await password.fill("wrong");
  await password.press("Enter");
  await expect(page.getByRole("alert")).toContainText("isn't right");

  await password.fill("snakeden-sample");
  await password.press("Enter");
  await expect(title(page, "Apps")).toBeVisible();
  await expect(page).toHaveTitle("Apps · SnakeDen");
});

test("an ended session leads to the login and back to the same page", async ({
  page,
  context,
}) => {
  await logIn(page, "/apps/cloud-server/miniflux");
  await expect(title(page, "Miniflux")).toBeVisible();

  await context.clearCookies();
  await page.getByRole("button", { name: "Restart app" }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Restart app" })
    .click();
  await expect(title(page, "Log in to SnakeDen")).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("den"))).toBeNull();

  await page.getByLabel("Password", { exact: true }).fill("snakeden-sample");
  await page.keyboard.press("Enter");
  await expect(title(page, "Miniflux")).toBeVisible();
});

test("logging out forgets what the browser knew", async ({ page }) => {
  await logIn(page, "/settings");
  await page.getByRole("button", { name: "Log out" }).click();
  await expect(title(page, "Log in to SnakeDen")).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("den"))).toBeNull();
  await page.reload();
  await expect(title(page, "Log in to SnakeDen")).toBeVisible();
});

test("a lost connection is mentioned and heals by itself", async ({
  page,
  context,
}) => {
  await logIn(page, "/apps");
  await expect(page.getByText("Jellyfin")).toBeVisible();
  await context.setOffline(true);
  await expect(page.getByText("Not connected.")).toBeVisible();
  await expect(page.getByText("Last updated just now")).toBeVisible();
  await expect(page.getByText("Jellyfin")).toBeVisible();

  await context.setOffline(false);
  await expect(page.getByText("Not connected.")).toBeHidden();
});
