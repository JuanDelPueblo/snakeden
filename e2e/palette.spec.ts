import { expect, logIn, test, title } from "./app.ts";

test("Enter opens the app itself and Shift+Enter its details", async ({
  page,
  context,
  isMobile,
}) => {
  test.skip(isMobile);
  await logIn(page);
  await expect(title(page, "Home")).toBeVisible();
  await page.keyboard.press("Control+k");
  await expect(page.getByPlaceholder("Search apps")).toBeFocused();
  await page.keyboard.type("grafa");
  await expect(page.getByRole("option")).toHaveCount(1);
  const opened = context.waitForEvent("page");
  await page.keyboard.press("Enter");
  await opened;
  await expect(page.getByRole("dialog")).toBeHidden();

  await page.keyboard.press("Control+k");
  await expect(page.getByPlaceholder("Search apps")).toBeFocused();
  await page.keyboard.type("grafa");
  await page.keyboard.press("Shift+Enter");
  await expect(title(page, "Grafana")).toBeFocused();
});

test("the best match comes first and is what Enter opens", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile);
  await logIn(page);
  await page.getByRole("button", { name: "Search" }).click();
  const options = page.getByRole("option");
  await expect(options.first()).toBeVisible();
  await page.keyboard.press("ArrowDown");
  // Every app on Home server fits too, by the name of its machine.
  await page.keyboard.type("home server");
  await expect(options.first()).toHaveAccessibleName("Home server");
  await expect(options.first()).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await expect(title(page, "Home server")).toBeFocused();
});

test("letters typed right after the shortcut arrive", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile);
  await logIn(page);
  await expect(title(page, "Home")).toBeVisible();
  // The search gets ready a second after the page.
  await page.waitForTimeout(2000);
  await page.keyboard.press("/");
  await page.keyboard.type("grafana");
  await expect(page.getByPlaceholder("Search apps")).toHaveValue("grafana");
});

test("a phone finds machines and app details by touch", async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile);
  await logIn(page);
  await page.getByRole("button", { name: "Search" }).tap();
  await page.getByPlaceholder("Search apps").fill("jelly");
  const match = page.getByRole("option", { name: /Jellyfin/ });
  await expect(match.getByText("Home server")).toBeVisible();
  await expect(match.getByText("Details", { exact: true })).toBeVisible();
  await match.getByTitle("Details of Jellyfin").tap();
  await expect(title(page, "Jellyfin")).toBeVisible();

  await page.getByRole("button", { name: "Search" }).tap();
  await page.getByPlaceholder("Search apps").fill("cloud server");
  await page.getByRole("option", { name: "Cloud server", exact: true }).tap();
  await expect(title(page, "Cloud server")).toBeVisible();
});

test("the search waits until a question is answered", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile);
  await logIn(page, "/apps/home-server/grafana");
  await page.getByRole("button", { name: "Stop app" }).click();
  const question = page.getByRole("alertdialog", { name: "Stop Grafana?" });
  await expect(question).toBeVisible();
  const search = page.getByPlaceholder("Search apps");
  await page.keyboard.press("Control+k");
  // It would need a moment to open.
  await page.waitForTimeout(1500);
  await expect(search).toBeHidden();

  await page.keyboard.press("Escape");
  await expect(question).toBeHidden();
  await page.keyboard.press("Control+k");
  await expect(search).toBeVisible();
  await page.keyboard.press("Control+k");
  await expect(search).toBeHidden();
});

test("the search opens while a message is on screen", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile);
  await page.route("**/api/apps/action", (route) =>
    route.fulfill({ status: 409, json: { problem: "Not now." } }),
  );
  await logIn(page, "/apps/home-server/mealie");
  await page.getByRole("button", { name: "Start app" }).click();
  const message = page.locator("[data-slot=toast]");
  await expect(message).toContainText("Not now.");
  const search = page.getByPlaceholder("Search apps");
  for (const key of ["Control+k", "/"]) {
    await page.keyboard.press(key);
    await expect(search).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(search).toBeHidden();
  }
  await expect(message).toBeVisible();
});
