import { expect, logIn, test, title } from "./app.ts";

/** Both sizes share one pretend homelab, so each has an app of its own. */
const own = (isMobile: boolean) =>
  isMobile
    ? { name: "Linkding", path: "/apps/cloud-server/linkding" }
    : { name: "Homebox", path: "/apps/home-server/homebox" };

test("an app goes back to an earlier state, and that can be undone too", async ({
  page,
  isMobile,
}) => {
  const { name, path } = own(isMobile);
  await logIn(page, path);
  await expect(title(page, name)).toBeVisible();
  const goBack = page.getByRole("button", { name: /^Go back to / });
  await expect(goBack).toHaveCount(2);
  await goBack.first().click();
  const question = page.getByRole("alertdialog", {
    name: new RegExp(`^Take ${name} back to `),
  });
  await expect(question).toContainText("its data from then");
  await question.getByRole("button", { name: "Cancel" }).click();
  await expect(question).toBeHidden();

  await goBack.first().click();
  await question.getByRole("button", { name: "Go back" }).click();
  await expect(question).toBeHidden();
  await expect(
    page.getByText("Installing the version from that"),
  ).toBeVisible();
  await expect(goBack).toHaveCount(3, { timeout: 15_000 });
  await expect(page.getByText("before going back")).toBeVisible();
  await expect(
    page.getByText("Took back the last changes").first(),
  ).toBeVisible();
});

test("an app is removed with the choice about its data, and can come back", async ({
  page,
  isMobile,
}) => {
  const [name, path] = isMobile
    ? ["Wallos", "/apps/cloud-server/wallos"]
    : ["Stirling PDF", "/apps/home-server/stirling-pdf"];
  await logIn(page, path);
  await page.getByRole("button", { name: "Remove app" }).click();
  const question = page.getByRole("alertdialog", { name: `Remove ${name}?` });
  const keep = question.getByRole("switch", { name: "Keep its data" });
  await expect(keep).toBeChecked();
  await keep.click();
  await expect(question).toContainText("deleted for good");
  await keep.click();
  const sent = page.waitForRequest("**/api/apps/remove");
  await question.getByRole("button", { name: "Remove app" }).click();
  expect((await sent).postDataJSON()).toMatchObject({ keepData: true });
  await expect(question).toBeHidden();
  await expect(page.getByRole("button", { name: "Start app" })).toBeEnabled({
    timeout: 15_000,
  });
  await expect(page.getByRole("button", { name: "Remove app" })).toBeHidden();
  await expect(page.getByText(/^Its data is in /)).toBeVisible();
});

test("SnakeDen doesn't offer to remove what it needs", async ({ page }) => {
  await logIn(page, "/apps/cloud-server/caddy");
  await expect(page.getByRole("button", { name: "Restart app" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Remove app" })).toBeHidden();
});

test("a secret gets a new value that nobody can read afterwards", async ({
  page,
  isMobile,
}) => {
  const path = isMobile
    ? "/apps/cloud-server/planka"
    : "/apps/home-server/immich";
  await logIn(page, `${path}/settings`);
  const secrets = page.getByRole("region", { name: "Secrets" });
  const change = secrets.getByRole("button", {
    name: "Change value of DB_PASSWORD",
  });
  await change.click();
  const field = secrets.getByLabel("New value for DB_PASSWORD");
  await expect(field).toBeFocused();
  await expect(field).toHaveAttribute("type", "password");
  await field.fill("a new password");
  await expect(page.getByText("New value for DB_PASSWORD")).toBeVisible();
  await secrets
    .getByRole("button", { name: "Keep DB_PASSWORD as it is" })
    .click();
  await expect(page.getByText("No changes yet")).toBeVisible();

  await secrets.getByRole("button", { name: "Add secret" }).click();
  await secrets.getByLabel("Name of the new secret").fill("DB_PASSWORD");
  await expect(page.getByText("is already in the list")).toBeVisible();
  await secrets.getByLabel("Name of the new secret").fill("API_KEY");
  await secrets.getByLabel("New value for API_KEY").fill("hunter2 hunter2");
  const answer = page.waitForResponse((response) =>
    response.url().endsWith("/api/apps/settings"),
  );
  await page.getByRole("button", { name: "Save changes" }).click();
  expect(await (await answer).text()).not.toContain("hunter2");
  await expect(page).toHaveURL(new RegExp(`${path}$`), { timeout: 20_000 });

  await page.goto(`${path}/settings`);
  await expect(
    secrets.getByRole("button", { name: "Change value of API_KEY" }),
  ).toBeVisible();
  const files = await page.request.get(
    `/api/apps/settings?id=${path.slice("/apps/".length)}`,
  );
  expect(await files.text()).not.toContain("hunter2");
});

test("the other files of an app can be changed as text", async ({ page }) => {
  await logIn(page, "/apps/home-server/jellyfin/settings");
  const row = page.getByRole("button", { name: /^app\.toml/ });
  await expect(row).toHaveAttribute("aria-expanded", "false");
  await row.click();
  const text = page.getByLabel("Text of app.toml");
  await expect(text).toHaveValue(/updates = "ask"/);
  await text.fill('name = "Jellyfin"\nupdates = "sometimes"\n');
  await expect(page.locator("#changes")).toContainText(
    "home-server/jellyfin/app.toml",
  );
  await page.getByRole("button", { name: "Save changes" }).click();
  // The checks of the config repo look at it before Git gets it.
  await expect(page.locator("#changes").getByRole("alert")).toContainText(
    "app.toml",
  );
});
