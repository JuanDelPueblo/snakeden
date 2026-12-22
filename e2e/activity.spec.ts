import { expect, logIn, test, title } from "./app.ts";

test("a problem leads to the place where it can be looked into", async ({
  page,
}) => {
  await logIn(page, "/activity");
  await page.getByRole("link", { name: "A disk in fast has failed" }).click();
  await expect(title(page, "Storage")).toBeVisible();
});

test("the history finds what failed, and says why", async ({ page }) => {
  await logIn(page, "/activity");
  await page.getByRole("link", { name: "History" }).click();
  const history = page.getByRole("main");
  await expect(history.getByText("Immich updated").first()).toBeVisible();
  await history.getByRole("button", { name: "Failed only" }).click();
  await expect(history.getByText("Immich updated")).toHaveCount(0);

  const failure = history.getByRole("button", { name: /update Nextcloud/ });
  await failure.first().click();
  await expect(history).toContainText("Check the internet connection");
  await history.getByRole("link", { name: "Open Nextcloud" }).click();
  await expect(title(page, "Nextcloud")).toBeVisible();
});

test("older entries of the history can be loaded", async ({ page }) => {
  await logIn(page, "/activity");
  await page.getByRole("link", { name: "History" }).click();
  const history = page.getByRole("main");
  const more = history.getByRole("button", { name: "Show older" });
  await expect(more).toBeVisible();
  const before = await history.getByRole("listitem").count();
  await more.click();
  await expect
    .poll(() => history.getByRole("listitem").count())
    .toBeGreaterThan(before);
});
