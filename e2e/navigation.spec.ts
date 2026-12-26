import { expect, finger, logIn, test, tileOf, title } from "./app.ts";

test("every section opens from the navigation", async ({ page, isMobile }) => {
  await logIn(page);
  await expect(title(page, "Home")).toBeVisible();
  const main = page.getByRole("navigation", { name: "Main" });

  for (const name of ["Apps", "Storage", "Activity", "Home"]) {
    await main.getByRole("link", { name }).click();
    await expect(title(page, name)).toBeFocused();
    await expect(main.getByRole("link", { name })).toHaveAttribute(
      "aria-current",
      "page",
    );
  }
  for (const name of ["Machines", "VMs", "Automations", "Settings"]) {
    if (isMobile) await main.getByRole("button", { name: "More" }).click();
    await page.getByRole("link", { name }).click();
    await expect(title(page, name)).toBeVisible();
  }
});

test("details open from a list and lead back to it", async ({ page }) => {
  await logIn(page, "/apps");
  await page.getByRole("link", { name: "Grafana" }).click();
  await expect(title(page, "Grafana")).toBeFocused();
  await page.goBack();
  await expect(title(page, "Apps")).toBeVisible();

  // The link at the top leads to the list as it was left.
  await page.getByRole("textbox", { name: "Filter apps" }).fill("charts");
  await page.getByRole("link", { name: "Grafana" }).click();
  await expect(title(page, "Grafana")).toBeFocused();
  await page.getByRole("main").getByRole("link", { name: "Apps" }).click();
  await expect(title(page, "Apps")).toBeFocused();
  // Other tests install some at the same time.
  await expect(page.getByText(/^1 of \d+ apps$/)).toBeVisible();
});

test("a page opens although the network changed while it loaded", async ({
  page,
}) => {
  await logIn(page);
  // Only once, because the app reloads right after that.
  await page.route(
    /\/assets\/.*\.js$/,
    (route) => route.abort("connectionaborted"),
    { times: 1 },
  );
  const failed = page.waitForEvent("requestfailed");
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "Storage" })
    .click();
  await failed;
  await expect(title(page, "Storage")).toBeVisible();
});

test("a page that can't be loaded says so and doesn't reload forever", async ({
  page,
}) => {
  await logIn(page);
  let loads = 0;
  page.on("load", () => loads++);
  // The app itself still loads, only the next page doesn't.
  const needed: string[] = await page.evaluate(() =>
    performance.getEntriesByType("resource").map(({ name }) => name),
  );
  await page.route(/\/assets\/.*\.js$/, (route) =>
    needed.includes(route.request().url())
      ? route.continue()
      : route.abort("connectionaborted"),
  );
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "Storage" })
    .click();
  await expect(page.getByText("Couldn't open this page")).toBeVisible();
  await page.waitForTimeout(2000);
  expect(loads).toBe(1);

  await page.unrouteAll();
  await page.getByRole("button", { name: "Reload page" }).click();
  await expect(title(page, "Storage")).toBeVisible();
});

test("an address that leads nowhere says so", async ({ page }) => {
  await logIn(page, "/no/such/page");
  await expect(title(page, "Page not found")).toBeVisible();
  await page.getByRole("link", { name: "Go to Home", exact: true }).click();
  await expect(title(page, "Home")).toBeVisible();
});

test("the keyboard reaches the content without passing the navigation", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile);
  await logIn(page, "/apps");
  await expect(title(page, "Apps")).toBeVisible();
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("link", { name: "Skip to content" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await expect(
    page.getByRole("button", { name: "Check for updates" }),
  ).toBeFocused();
});

test("the sidebar stays narrow after a reload", async ({ page, isMobile }) => {
  test.skip(isMobile);
  await logIn(page);
  await page.getByRole("button", { name: "Hide menu" }).click();
  await page.reload();
  await page.getByRole("button", { name: "Show menu" }).click();
  await expect(page.getByRole("button", { name: "Hide menu" })).toBeVisible();
});

test("no page scrolls sideways, even at 200% zoom", async ({
  page,
  isMobile,
}) => {
  if (!isMobile) await page.setViewportSize({ width: 720, height: 450 });
  await logIn(page);
  for (const path of [
    "/",
    "/apps",
    "/storage",
    "/storage/backups",
    "/storage/backups/add?machine=home-server",
    "/storage/backups/restore?machine=home-server&item=app:immich",
    "/vms",
    "/vms/add",
    "/vms/home-server/home-assistant/settings",
    "/vms/home-server/home-assistant/console",
    "/storage/shares/add?machine=home-server",
    "/storage/shares/change?share=home-server%2Fshare+Photos",
    "/machines",
    "/machines/home-server",
    "/machines/home-server/storage",
    "/machines/home-server/system",
    "/machines/garage-server",
    "/machines/cloud-server",
    "/machines/add",
    "/automations",
    "/config",
    "/activity",
    "/settings",
  ]) {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    const extra = await page.evaluate(
      () => document.documentElement.scrollWidth - innerWidth,
    );
    expect(extra, path).toBeLessThanOrEqual(0);
  }
});

test("going back takes along what lies over the page", async ({
  page,
  isMobile,
}) => {
  await logIn(page, "/apps");
  await page.getByRole("link", { name: "Grafana" }).click();
  await page.getByRole("button", { name: "Stop app" }).click();
  const question = page.getByRole("alertdialog", { name: "Stop Grafana?" });
  await expect(question).toBeVisible();
  await page.goBack();
  await expect(title(page, "Apps")).toBeVisible();
  await expect(question).toBeHidden();

  if (!isMobile) return;
  await page.getByRole("link", { name: "Grafana" }).click();
  await page.getByRole("button", { name: "More", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "More" })).toBeVisible();
  await page.goBack();
  await expect(title(page, "Apps")).toBeVisible();
  await expect(page.getByRole("dialog", { name: "More" })).toBeHidden();
});

test("the Back button of a phone only closes the dialog or menu", async ({
  page,
  isMobile,
}) => {
  // Only a real phone sends this, so the test stands in for the browser.
  await page.addInitScript(() => {
    const open = new Set<EventTarget>();
    class Watcher extends EventTarget {
      constructor() {
        super();
        open.add(this);
      }
      destroy() {
        open.delete(this);
      }
    }
    const pressBack = () => {
      const last = [...open].at(-1);
      if (!last) return history.back();
      open.delete(last);
      last.dispatchEvent(new Event("close"));
    };
    Object.assign(globalThis, { CloseWatcher: Watcher, pressBack });
  });
  const pressBack = () =>
    page.evaluate(() =>
      (globalThis as unknown as { pressBack: () => void }).pressBack(),
    );
  await logIn(page, "/apps");
  await page.getByRole("link", { name: "Grafana" }).click();
  await page.getByRole("button", { name: "Stop app" }).click();
  const question = page.getByRole("alertdialog", { name: "Stop Grafana?" });
  await expect(question).toBeVisible();
  await pressBack();
  await expect(question).toBeHidden();
  await expect(title(page, "Grafana")).toBeVisible();
  await pressBack();
  await expect(title(page, "Apps")).toBeVisible();

  await page.getByRole("button", { name: "More for Grafana" }).click();
  await expect(page.getByRole("menu")).toBeVisible();
  await pressBack();
  await expect(page.getByRole("menu")).toBeHidden();
  await expect(title(page, "Apps")).toBeVisible();

  if (!isMobile) return;
  await page.getByRole("link", { name: "Home", exact: true }).tap();
  const { up } = await finger(page, tileOf(page, "Grafana"));
  const menu = page.getByRole("dialog", { name: "Grafana" });
  await expect(menu).toBeVisible();
  await up();
  await pressBack();
  await expect(menu).toBeHidden();
  await expect(page).toHaveURL("/");
});

test("a first visit recovers when the app doesn't arrive", async ({ page }) => {
  await page.route(/\/assets\/index-.*\.js$/, (route) => route.abort(), {
    times: 1,
  });
  await page.goto("/");
  await expect(title(page, "Log in to SnakeDen")).toBeVisible();
});

test("a first visit without the app says so and doesn't reload forever", async ({
  page,
}) => {
  let loads = 0;
  page.on("load", () => loads++);
  await page.route(/\/assets\/index-.*\.js$/, (route) => route.abort());
  await page.goto("/");
  await expect(title(page, "Couldn't open SnakeDen")).toBeVisible();
  await page.waitForTimeout(2000);
  expect(loads).toBeLessThanOrEqual(2);
  await page.unrouteAll();
  await page.getByRole("button", { name: "Reload page" }).click();
  await expect(title(page, "Log in to SnakeDen")).toBeVisible();
});
