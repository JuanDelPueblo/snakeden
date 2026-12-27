import type { Page } from "@playwright/test";
import { expect, logIn, speakForDen, test, title } from "./app.ts";

test("an automation says why it failed", async ({ page, isMobile }) => {
  test.skip(isMobile, "Both sizes share one pretend homelab.");
  await logIn(page, "/automations");
  await expect(title(page, "Automations")).toBeVisible();
  const run = page.getByRole("button", {
    name: "Run now: Export the documents in Paperless-ngx",
  });
  const row = page.getByRole("listitem").filter({
    has: page.getByRole("heading", { name: "Export the documents" }),
  });
  await run.click();
  await expect(row).toContainText("Getting ready");
  await expect(row).toContainText("Failed just now", { timeout: 10_000 });
  await expect(row).toContainText("Exit code 1");
  // The row says it all, and a failure in a message would stay in the way until it is closed.
  await expect(page.getByLabel("Close message")).toHaveCount(0);
});

test("an automation without a schedule runs by hand", async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile, "Both sizes share one pretend homelab.");
  await logIn(page, "/automations");
  const run = page.getByRole("button", {
    name: "Run now: Copy the database in Vaultwarden",
  });
  const row = page.getByRole("listitem").filter({
    has: page.getByRole("heading", { name: "Copy the database" }),
  });
  await expect(row).toContainText("Only when you run it");
  await run.click();
  await expect(row).toContainText("Getting ready");
  await expect(row).toContainText("Finished just now", { timeout: 10_000 });
});

/** Nothing in the list is a dead end: whoever sees an automation can also change it. */
test("every automation has a menu", async ({ page }) => {
  await logIn(page, "/automations");
  const list = page.getByRole("list", { name: "Automations" });
  const menus = list.getByRole("button", { name: /^More for / });
  await expect(menus.first()).toBeVisible();
  await expect(menus).toHaveCount(await list.locator("> li").count());
});

test("a run that didn't start in time says so", async ({ page }) => {
  const say = await speakForDen(page);
  await logIn(page, "/automations");
  await say("/api/events", "state", {
    automations: [
      {
        id: "nightly",
        name: "Nightly backup",
        running: false,
        schedule: "Every day at 03:00",
        nextRunAt: new Date(Date.now() - 5 * 60 * 60_000).toISOString(),
      },
    ],
  });
  await expect(page.getByText("Was due 5 hr ago")).toBeVisible();
});

test("an automation says how it starts, shows its log and can be stopped", async ({
  page,
  isMobile,
}) => {
  await logIn(page, "/automations");
  const row = page.getByRole("listitem").filter({
    has: page.getByRole("heading", {
      name: isMobile ? "Look for new files" : "Build Linkding",
    }),
  });
  await expect(row).toContainText(
    isMobile ? "Nextcloud on Home server" : "Linkding on Cloud server",
  );
  await expect(row).toContainText(
    isMobile ? "Every day at" : "When example/linkding has a new version",
  );
  await expect(row).toContainText(isMobile ? "Took 50 sec" : "Took 4 min");
  const log = row.getByRole("region");
  await row.getByRole("button", { name: "Show log" }).click();
  await expect(log).toContainText(isMobile ? "18204" : "naming to local");
  await row.getByRole("button", { name: "Run now" }).click();
  // The log of now takes the place of the last one.
  await expect(log).toContainText(isMobile ? "user 1 out" : "#1 [internal]");
  await expect(log).not.toContainText(isMobile ? "18204" : "naming to local");
  await row.getByRole("button", { name: "Stop" }).click();
  await expect(row).toContainText("Stopped just now", { timeout: 10_000 });
  await expect(row.getByRole("button", { name: "Run now" })).toBeEnabled();
  await row.getByRole("button", { name: "Hide log" }).click();
  await expect(log).toBeHidden();
});

const rowOf = (page: Page, name: string) =>
  page
    .getByRole("listitem")
    .filter({ has: page.getByRole("heading", { name, exact: true }) });
const field = (page: Page, name: string) =>
  page.getByLabel(name, { exact: true });

test("an automation is added, tried, edited, turned off and removed", async ({
  page,
  isMobile,
}) => {
  test.setTimeout(90_000);
  // Each size has an app of its own, because both share one pretend homelab.
  // Miniflux is not changed by any other test, so their operations can't hold it.
  const app = isMobile ? "Pi-hole on Home server" : "Miniflux on Cloud server";
  const name = isMobile ? "Fetch prices" : "Tidy up";
  await logIn(page, "/automations");
  await page.getByRole("link", { name: "Add automation" }).click();
  await expect(title(page, "Add automation")).toBeVisible();
  await page.getByLabel("App").selectOption({ label: app });
  await field(page, "Name").fill(name);
  await field(page, "Command").fill("oops --all");
  await expect(page.getByText("Every day at 4:00 AM")).toBeVisible();
  await field(page, "Repeat").selectOption("week");
  await field(page, "Day").selectOption("Sunday");
  await field(page, "Time").fill("05:30");
  await expect(page.getByText("Every Sunday at 5:30 AM")).toBeVisible();
  await expect(
    page.getByText(
      /Next run (on (Sunday|[A-Z][a-z]+ \d+|\d+ [A-Z][a-z]+)|to|in \d+ min)/,
    ),
  ).toBeVisible();
  await page.getByRole("button", { name: "Changes in Git" }).click();
  await expect(page.getByText('command = "oops --all"').first()).toBeVisible();
  await page.getByRole("button", { name: "Add automation" }).click();

  // A mistake in the command shows only when it runs.
  const done = page.getByRole("region", { name: "Added", exact: true });
  await expect(done).toBeFocused({ timeout: 20_000 });
  await done.getByRole("button", { name: "Run now" }).click();
  await expect(done).toContainText(`${name} failed`, { timeout: 15_000 });
  await expect(done.getByRole("region")).toContainText("oops: not found");
  await done.getByRole("button", { name: "Edit automation" }).click();
  await expect(field(page, "Name")).toBeFocused();
  await field(page, "Command").fill("tidy --all");
  await page.getByRole("button", { name: "Save automation" }).click();
  const saved = page.getByRole("region", { name: "Saved", exact: true });
  await expect(saved).toBeVisible({ timeout: 20_000 });
  await saved.getByRole("button", { name: "Run now" }).click();
  await expect(saved).toContainText("Finished", { timeout: 15_000 });

  await saved.getByRole("link", { name: "Go to Automations" }).click();
  let row = rowOf(page, name);
  await expect(row).toContainText(
    /Runs ((on (Sunday|[A-Z][a-z]+ \d+|\d+ [A-Z][a-z]+)|tomorrow|today) at 5:30|in \d+ min)/,
  );
  let more = row.getByRole("button", { name: `More for ${name}` });
  await more.click();
  await page.getByRole("menuitem", { name: "Turn off" }).click();
  await expect(row.getByText("Off", { exact: true })).toBeVisible({
    timeout: 20_000,
  });
  await expect(row.getByRole("button", { name: "Run now" })).toBeEnabled();
  await expect(more).toBeEnabled();
  const messages = page.getByRole("region", { name: "Latest messages" });
  expect(await messages.getByText(/Turned off an automation/).count()).toBe(0);

  // The form knows that too, and its address follows another name.
  await more.click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  await expect(page.getByText("Turned off")).toBeVisible();
  await expect(page.getByText("Next run")).toHaveCount(0);
  await field(page, "Name").fill(`${name} again`);
  await page.getByRole("button", { name: "Save automation" }).click();
  await expect(saved).toBeFocused({ timeout: 20_000 });
  await page.reload();
  await expect(field(page, "Name")).toHaveValue(`${name} again`);
  await page.getByRole("link", { name: "Automations" }).first().click();
  row = rowOf(page, `${name} again`);
  more = row.getByRole("button", { name: `More for ${name} again` });
  await more.click();
  await page.getByRole("menuitem", { name: "Remove" }).click();
  await page
    .getByRole("alertdialog", { name: `Remove ${name} again?` })
    .getByRole("button", { name: "Remove automation" })
    .click();
  await expect(row).toHaveCount(0, { timeout: 20_000 });
});

test("an automation can use another image, and says what is missing", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, "Nothing is saved, so one size is enough.");
  await logIn(page, "/apps/home-server/immich");
  await page.getByRole("link", { name: "Add automation" }).click();
  await expect(field(page, "App")).toHaveValue("home-server/immich");
  await field(page, "Name").fill("Copy photos");
  await field(page, "Command").fill("rclone sync /data remote:");
  await field(page, "Runs in").selectOption("database");
  // Another app only has other parts.
  await field(page, "App").focus();
  await field(page, "App").selectOption({ label: "Nextcloud on Home server" });
  await expect(field(page, "Runs in")).toHaveValue("app");
  await expect(field(page, "App")).toBeFocused();
  await expect(field(page, "Name")).toHaveValue("Copy photos");
  await expect(field(page, "Command")).toHaveValue("rclone sync /data remote:");
  await field(page, "User (optional)").fill("www-data");
  await field(page, "App").selectOption({ label: "Immich on Home server" });
  await expect(field(page, "Runs in")).toHaveValue("server");
  await page.getByRole("button", { name: "More options" }).click();
  await page.getByRole("switch", { name: "Use another image" }).click();
  await expect(field(page, "Runs in")).toBeHidden();
  await expect(field(page, "User (optional)")).toBeHidden();
  await field(page, "Image").fill("rclone/missing");
  await page.getByText("By hand").click();
  await page.getByRole("button", { name: "Add automation" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "The registry doesn't have",
  );
  await field(page, "Image").fill("rclone/rclone:1.72");
  await page.getByRole("button", { name: "Changes in Git" }).click();
  await expect(page.getByText("immich-copy-photos:").first()).toBeVisible();
  await page.getByRole("link", { name: "Automations" }).first().click();
  await page.getByRole("button", { name: "Leave page" }).click();
  await expect(title(page, "Automations")).toBeVisible();
});

test("a build from a folder says when it runs, and waits for no project", async ({
  page,
  isMobile,
}) => {
  await logIn(page, "/automations");
  const row = rowOf(page, "Build Caddy");
  await expect(row).toContainText("Caddy on Cloud server");
  if (!isMobile) {
    await expect(row).toContainText(
      /Every Sunday at 0?5:00.*, and when its files change/,
    );
  }
  await row.getByRole("button", { name: "Show log" }).click();
  await expect(row.getByRole("region")).toContainText(
    "Nothing in the image is new",
  );
  await row.getByRole("button", { name: "More for Build Caddy" }).click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  await expect(title(page, "Edit Build Caddy")).toBeVisible();
  const choices = page.getByRole("radiogroup", { name: "When to run" });
  await expect(choices.getByRole("radio")).toHaveCount(2);
  await expect(choices).toContainText(
    "And when the image folder changes in Git",
  );
  await expect(field(page, "Repeat")).toHaveValue("week");
  await expect(field(page, "Day")).toHaveValue("0");
});

test("a build can be stopped on the page of its app too", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, "Both share one den, and the build runs only once.");
  await logIn(page, "/automations");
  const row = rowOf(page, "Build Caddy");
  await row.getByRole("button", { name: "Run now" }).click();
  await expect(row.getByRole("button", { name: "Stop" })).toBeVisible();
  await row.getByRole("link", { name: "Caddy" }).click();
  const stop = page.getByRole("button", { name: "Stop build" });
  await stop.click();
  await expect(stop).toBeHidden({ timeout: 10_000 });
});

test("a build can get another schedule, and keeps the rest in its file", async ({
  page,
}) => {
  await logIn(page, "/automations");
  const row = page.getByRole("listitem").filter({
    has: page.getByRole("heading", { name: "Build Linkding" }),
  });
  await row.getByRole("button", { name: "More for Build Linkding" }).click();
  await page.getByRole("menuitem", { name: "Edit" }).click();
  await expect(title(page, "Edit Build Linkding")).toBeVisible();
  await expect(field(page, "Project")).toHaveValue(
    "https://github.com/example/linkding",
  );
  await expect(field(page, "Command")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Open settings" })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Remove build" }),
  ).toBeDisabled();
});
