import type { Operation } from "../src/core/types.ts";
import { expect, logIn, speakForDen, test, title } from "./app.ts";

test("a problem leads to the place where it can be looked into", async ({
  page,
}) => {
  await logIn(page, "/activity/problems");
  await page
    .getByRole("link", { name: "Disk nvme1n1 in pool fast has failed" })
    .click();
  await expect(title(page, "Home server")).toBeVisible();
  await expect(
    page.getByRole("region", { name: "fast", exact: true }),
  ).toBeFocused();
});

test("the problems page clears an old warning when it is resolved", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/activity/problems");
  const problem = page.getByRole("link", {
    name: /^Home server · Disk nvme1n1/,
  });
  await expect(problem).toBeVisible();
  await say("/api/events", "state", {
    alerts: [],
    apps: [],
    automations: [],
    configSources: [],
    connections: [],
    machines: [],
    operations: [],
    pools: [],
  });
  await expect(problem).toHaveCount(0);
  await expect(page.getByText("No current problems")).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Changes", exact: true }),
  ).toBeVisible();
});

test("the history finds what failed, and says why", async ({ page }) => {
  await logIn(page, "/activity");
  await page.getByRole("link", { name: "Changes", exact: true }).click();
  const history = page.getByRole("main");
  // Other tests make changes too, and then it's further down.
  const good = history.getByText("Immich updated").first();
  const more = history.getByRole("button", { name: "Show older" });
  await expect(async () => {
    if (!(await good.isVisible())) await more.click({ timeout: 1000 });
    await expect(good).toBeVisible({ timeout: 1000 });
  }).toPass();
  await history.getByRole("button", { name: "Failed only" }).click();
  await expect(history.getByText("Immich updated")).toHaveCount(0);

  const failure = history.getByRole("button", { name: /update Nextcloud/ });
  await failure.first().click();
  await expect(history).toContainText("Check the internet connection");
  await history.getByRole("link", { name: "Open Nextcloud" }).click();
  await expect(title(page, "Nextcloud")).toBeVisible();
});

test("the history shows which packages an update has changed", async ({
  page,
}) => {
  await logIn(page, "/activity");
  await page.getByRole("link", { name: "Changes", exact: true }).click();
  const history = page.getByRole("main");
  const update = history
    .getByRole("button", { name: /Installed updates on Cloud server/ })
    .first();
  const more = history.getByRole("button", { name: "Show older" });
  await expect(async () => {
    if (!(await update.isVisible())) await more.click({ timeout: 1000 });
    await expect(update).toBeVisible({ timeout: 1000 });
  }).toPass();
  await expect(update).toContainText("Automatic");
  await expect(update).toContainText("4 packages");
  await update.click();
  const packages = history.getByRole("list", { name: "Packages" });
  await expect(packages).toContainText("6.12.73-1 to 6.12.74-2");
  await expect(packages).toContainText("6.12.69-1, removed");
});

test("older entries of the history can be loaded", async ({ page }) => {
  await logIn(page, "/activity");
  await page.getByRole("link", { name: "Changes", exact: true }).click();
  const history = page.getByRole("main");
  const more = history.getByRole("button", { name: "Show older" });
  await expect(more).toBeVisible();
  const before = await history.getByRole("listitem").count();
  await more.click();
  await expect
    .poll(() => history.getByRole("listitem").count())
    .toBeGreaterThan(before);
});

test("older entries come also when something new happens meanwhile", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/activity/history");
  const older = Promise.withResolvers<void>();
  let count = 0;
  await page.route("**/api/operations?before=*", async (route) => {
    // Only the first answer is late.
    if (count++ === 0) await older.promise;
    await route.continue().catch(() => {});
  });
  const history = page.getByRole("main");
  const more = history.getByRole("button", { name: "Show older" });
  await expect(more).toBeEnabled();
  const before = await history.getByRole("listitem").count();
  await more.click();
  await expect(more).toBeDisabled();
  await say("/api/events", "state", { operations: [change(0)] });
  await expect
    .poll(() => history.getByRole("listitem").count())
    .toBeGreaterThan(before + 1);
  older.resolve();
});

/** A change that failed, the first one at midnight and each later one a minute after the last. */
const change = (index: number): Operation => {
  const at = new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString();
  return {
    id: `change-${String(index).padStart(3, "0")}`,
    action: "restart",
    title: `Restart app ${index}`,
    target: { kind: "app", id: `home-server/app-${index}`, name: `${index}` },
    status: "failed",
    steps: [],
    startedAt: at,
    finishedAt: at,
  };
};

test("the history has no gaps when it stays open for long", async ({
  page,
}) => {
  const say = await speakForDen(page);
  let count = 1;
  const newestFirst = () =>
    Array.from({ length: count }, (_, i) => change(i)).reverse();
  await page.route("**/api/operations?*", (route) =>
    route.fulfill({ json: { operations: newestFirst(), more: false } }),
  );
  await logIn(page, "/activity/history");
  const rows = page.getByRole("main").getByText(/^Couldn't restart app \d+$/);
  while (count < 30) {
    count += 1;
    // The live state only has the newest ones.
    await say("/api/events", "state", {
      operations: newestFirst().slice(0, 20),
    });
  }
  await expect(rows).toHaveCount(30);
});

test("trying again after a failed reload brings the new messages", async ({
  page,
}) => {
  const say = await speakForDen(page);
  const message = (id: number, title: string) => ({
    id,
    title,
    source: "topic:backups",
    level: "info",
    at: new Date(Date.UTC(2026, 0, 1, 0, id)).toISOString(),
    read: true,
  });
  let answer: object | undefined = {
    notifications: [message(2, "Second message")],
    next: "2-2",
  };
  await page.route(/\/api\/notifications\?/, (route) => {
    if (new URL(route.request().url()).searchParams.has("before")) {
      const notifications = [message(1, "First message")];
      return route.fulfill({ json: { notifications } });
    }
    return answer
      ? route.fulfill({ json: answer })
      : route.fulfill({ status: 500, json: { problem: "The disk is full." } });
  });
  await logIn(page, "/activity");
  const inbox = page.getByRole("main");
  await expect(inbox.getByText("Second message")).toBeVisible();

  answer = undefined;
  await say("/api/events", "state", {
    notifications: { unread: 0, revision: 9e15 },
  });
  await expect(inbox.getByText("The disk is full.")).toBeVisible();
  answer = { notifications: [message(3, "Third message")], next: "3-3" };
  await inbox.getByRole("button", { name: "Try again" }).click();
  await expect(inbox.getByText("Third message")).toBeVisible();
});

test("Notifications and Changes stay in view at the top of a small phone", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await logIn(page, "/activity");
  const main = page.getByRole("main");
  const notifications = main.getByRole("link", { name: /^Notifications/ });
  const changes = main.getByRole("link", { name: "Changes", exact: true });
  await expect(notifications).toBeInViewport();
  await expect(notifications).toHaveAttribute("aria-current", "page");
  await expect(changes).toBeInViewport();
  const changesBox = await changes.boundingBox();
  const notificationsBox = await notifications.boundingBox();
  expect(changesBox?.y).toBeLessThan(220);
  expect(notificationsBox?.y).toBeLessThan(220);

  // Keyboard selection keeps the selected control and the first change in view.
  await changes.focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/activity\/history$/);
  await expect(changes).toHaveAttribute("aria-current", "page");
  await expect(changes).toBeInViewport();
  await expect(main.getByRole("listitem").first()).toBeInViewport();

  // The mouse brings the messages back, with the first message in view.
  await notifications.click();
  await expect(page).toHaveURL(/\/activity$/);
  await expect(notifications).toHaveAttribute("aria-current", "page");
  await expect(notifications).toBeInViewport();
  await expect(main.getByRole("listitem").first()).toBeInViewport();
});

test("current problems and unread notifications have separate lists and counts", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await page.setViewportSize({ width: 320, height: 568 });
  await logIn(page, "/activity");
  await say("/api/events", "state", {
    notifications: { unread: 14, revision: 9e15 },
  });
  const main = page.getByRole("main");
  const notifications = main.getByRole("link", { name: /^Notifications/ });
  const problemsTab = main.getByRole("link", { name: /^Problems/ });
  await expect(notifications).toContainText("14 unread");
  await expect(
    page.getByRole("link", { name: "Inbox, 14 unread", exact: true }),
  ).toBeVisible();
  const problems = main.getByRole("region", {
    name: /^\d+ problems? need attention$/,
  });
  await expect(problems).toHaveCount(0);
  await problemsTab.click();
  await expect(page).toHaveURL(/\/activity\/problems$/);
  await expect(problemsTab).toBeFocused();
  await expect(problems).toBeVisible();
  const links = problems
    .getByRole("list", { name: "Problems" })
    .getByRole("link");
  const count = await links.count();
  expect(count).toBeGreaterThan(4);
  await expect(problemsTab).toContainText(`${count} active`);
  await expect(links.first()).toBeInViewport();
  await expect(
    main.getByRole("button", { name: "Mark all as read" }),
  ).toHaveCount(0);
  await main.getByRole("link", { name: "Changes", exact: true }).click();
  await expect(problems).toHaveCount(0);
  await expect(notifications).toContainText("14 unread");
});

test("changes keep their order by day with exact recovery state and metadata", async ({
  page,
}) => {
  const say = await speakForDen(page);
  const now = Date.now();
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const todayAt = Math.max(startOfToday.getTime() + 1000, now - 60_000);
  const yesterdayAt = startOfToday.getTime() - 60 * 60_000;
  const operation = (
    id: string,
    at: number,
    overrides: Partial<Operation>,
  ): Operation => ({
    id,
    action: "update",
    title: "Update Jellyfin",
    target: { kind: "app", id: "home-server/jellyfin", name: "Jellyfin" },
    status: "failed",
    steps: [],
    startedAt: new Date(at).toISOString(),
    finishedAt: new Date(at + 14_000).toISOString(),
    ...overrides,
  });
  const operations = [
    operation("op-1", yesterdayAt, {
      action: "restart",
      title: "Restart Jellyfin",
      status: "succeeded",
      steps: [
        { title: "Stopping the app", status: "succeeded" },
        { title: "Starting the app", status: "succeeded" },
      ],
    }),
    operation("op-4", todayAt, {
      appRecovered: true,
      from: "the main den",
      steps: [
        { title: "Waiting until it's healthy", status: "failed" },
        { title: "Going back to the version before", status: "succeeded" },
      ],
      problem:
        "The new version of Jellyfin exited repeatedly. The previous version is running again with its earlier data.",
    }),
    operation("op-2", todayAt, {
      action: "update",
      title: "Update Nextcloud",
      target: { kind: "app", id: "home-server/nextcloud", name: "Nextcloud" },
      steps: [{ title: "Downloading the new version", status: "failed" }],
      problem: "Couldn't download the new version of Nextcloud.",
    }),
    operation("op-3", todayAt, {
      title: "Update Grafana",
      target: { kind: "app", id: "home-server/grafana", name: "Grafana" },
      steps: [
        { title: "Downloading the new version", status: "succeeded" },
        { title: "Waiting until it's healthy", status: "failed" },
        { title: "Going back to the version before", status: "failed" },
      ],
      problem: "Going back to the version before didn't finish.",
    }),
  ];
  await page.route("**/api/operations?*", (route) =>
    route.fulfill({ json: { operations, more: false } }),
  );
  await logIn(page, "/activity/history");
  await say("/api/events", "state", { operations });
  const history = page.getByRole("main");
  const rows = history.getByRole("listitem");
  await expect(rows).toHaveCount(4);

  // Newest first, also when the list arrives unordered.
  await expect(rows.nth(0)).toContainText("Couldn't update Jellyfin");
  await expect(rows.nth(1)).toContainText("Couldn't update Grafana");
  await expect(rows.nth(2)).toContainText("Couldn't update Nextcloud");
  await expect(rows.nth(3)).toContainText("Jellyfin restarted");

  // Entries are grouped by day, with today first.
  const headings = history.getByRole("heading", { level: 2 });
  await expect(headings).toHaveCount(2);
  await expect(headings.nth(0)).toHaveText("Today");

  // A failed update states the update's result and the recovery separately.
  const recovered = rows.nth(0).getByRole("button");
  await expect(recovered).toContainText("Couldn't update Jellyfin");
  await expect(recovered).toContainText("Previous app state restored");
  await expect(recovered).toContainText("Home server");
  await expect(recovered).toContainText("Took 14 sec");
  await expect(recovered).toContainText("From the main den");
  await expect(recovered).toHaveAttribute("aria-expanded", "false");
  await expect(
    rows.nth(0).getByText("Previous app state restored"),
  ).toBeVisible();

  // Recovery that was attempted but not confirmed is not presented as success.
  const unconfirmed = rows.nth(1).getByRole("button");
  await expect(unconfirmed).toContainText("Couldn't update Grafana");
  await expect(unconfirmed).toContainText("Recovery not confirmed");

  // A failure before the update began doesn't claim that recovery was needed.
  const download = rows.nth(2).getByRole("button");
  await expect(download).toContainText("Couldn't update Nextcloud");
  await expect(download).not.toContainText("Recovery not confirmed");

  // Opening the row still shows its problem, steps and way to the app.
  await recovered.click();
  await expect(recovered).toHaveAttribute("aria-expanded", "true");
  await expect(rows.nth(0)).toContainText(
    "The new version of Jellyfin exited repeatedly.",
  );
  await expect(
    rows.nth(0).getByRole("link", { name: "Open Jellyfin" }),
  ).toBeVisible();
});
