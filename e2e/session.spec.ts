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

test.describe("with notifications on screen", () => {
  test.use({ serviceWorkers: "allow" });

  test("logging out forgets what the browser knew", async ({ page }) => {
    // Browsers for tests show no notifications.
    await page.addInitScript(() => {
      const shown = new Set(["A pool needs you"]);
      ServiceWorkerRegistration.prototype.getNotifications = async () =>
        [...shown].map(
          (title) => ({ close: () => shown.delete(title) }) as never,
        );
      Object.assign(globalThis, { shown });
    });
    await logIn(page, "/settings");
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.route("**/sources", (route) => route.abort());
    await page.getByRole("switch", { name: "Critical alerts" }).click();
    const message = page.getByText("Couldn't reach the server");
    await expect(message).toBeVisible();

    await page.getByRole("button", { name: "Log out" }).click();
    await expect(title(page, "Log in to SnakeDen")).toBeVisible();
    await expect(message).toBeHidden({ timeout: 1000 });
    expect(
      await page.evaluate(
        () => (globalThis as unknown as { shown: Set<string> }).shown.size,
      ),
    ).toBe(0);
    expect(await page.evaluate(() => localStorage.getItem("den"))).toBeNull();
    await page.reload();
    await expect(title(page, "Log in to SnakeDen")).toBeVisible();
  });
});

test("a login and a log-out count for every tab", async ({ page, context }) => {
  await logIn(page, "/settings");
  const other = await context.newPage();
  await other.goto("/apps");
  await expect(title(other, "Apps")).toBeVisible();
  await page.getByRole("button", { name: "Log out" }).click();
  await expect(title(other, "Log in to SnakeDen")).toBeVisible();

  await page.getByLabel("Password", { exact: true }).fill("snakeden-sample");
  await page.keyboard.press("Enter");
  await expect(title(page, "Settings")).toBeVisible();
  await expect(title(other, "Apps")).toBeVisible({ timeout: 10_000 });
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
