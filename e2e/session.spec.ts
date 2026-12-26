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
    await logIn(page, "/settings/notifications");
    await page.evaluate(() => navigator.serviceWorker.ready);
    await page.route("**/sources", (route) => route.abort());
    await page.getByRole("switch", { name: "Critical alerts" }).click();
    const message = page.getByText("Couldn't reach the server");
    await expect(message).toBeVisible();

    await page.getByRole("link", { name: "General", exact: true }).click();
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

test("the login shows up although the den doesn't answer", async ({ page }) => {
  await page.route("**/api/**", () => {});
  await page.goto("/");
  await expect(title(page, "Log in to SnakeDen")).toBeVisible({
    timeout: 10_000,
  });
});

test("the end of a session keeps what isn't saved", async ({
  page,
  context,
}) => {
  await logIn(page, "/apps/home-server/jellyfin/settings");
  const zone = page.getByRole("textbox", { name: "TZ", exact: true });
  const logInAgain = async () => {
    await expect(title(page, "Log in to SnakeDen")).toBeVisible();
    await page.getByLabel("Password", { exact: true }).fill("snakeden-sample");
    await page.keyboard.press("Enter");
    await expect(title(page, "Jellyfin settings")).toBeVisible();
    // It compares with Git again first.
    await expect(zone).toBeEnabled();
  };
  const why = page.getByText("Your login has ended.");

  await zone.fill("Etc/UTC");
  await context.clearCookies();
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(why).toBeVisible();
  await logInAgain();
  await expect(zone).toHaveValue("Etc/UTC");

  const other = await context.newPage();
  await other.goto("/settings");
  await other.getByRole("button", { name: "Log out" }).click();
  await expect(title(page, "Log in to SnakeDen")).toBeVisible();
  await expect(why).toBeHidden();
  await logInAgain();
  await expect(zone).toHaveValue("Etc/UTC");

  // What the person gives up on purpose stays gone.
  await page.getByRole("link", { name: "Jellyfin", exact: true }).click();
  await page.getByRole("button", { name: "Discard changes" }).click();
  await page.getByRole("link", { name: "Change settings" }).click();
  await expect(zone).toHaveValue("Europe/Zurich");
});

test("everything works in a browser that is out of space", async ({
  page,
  isMobile,
}) => {
  await logIn(page, "/machines");
  await page.evaluate(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException("Full", "QuotaExceededError");
    };
  });
  if (!isMobile) {
    await page.getByRole("button", { name: "Hide menu" }).click();
    await expect(page.getByRole("button", { name: "Show menu" })).toBeVisible();
  }
  const main = page.getByRole("navigation", { name: "Main" });
  if (isMobile) await main.getByRole("button", { name: "More" }).click();
  await (isMobile ? page.getByRole("navigation", { name: "More" }) : main)
    .getByRole("link", { name: "Settings", exact: true })
    .click();
  await expect(title(page, "Settings")).toBeVisible();
  await page.getByRole("button", { name: "Log out" }).click();
  await expect(title(page, "Log in to SnakeDen")).toBeVisible();
});

test("the app opens in a browser that lets it store nothing", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(globalThis, "localStorage", {
      get() {
        throw new DOMException("Blocked", "SecurityError");
      },
    });
  });
  await page.goto("/");
  await expect(title(page, "Log in to SnakeDen")).toBeVisible();
  await logIn(page);
});
