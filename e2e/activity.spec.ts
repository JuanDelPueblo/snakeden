import type { Operation } from "../src/core/types.ts";
import { expect, logIn, speakForDen, test, title } from "./app.ts";

test("a problem leads to the place where it can be looked into", async ({
  page,
}) => {
  await logIn(page, "/activity");
  await page
    .getByRole("link", { name: "Disk nvme1n1 in pool fast has failed" })
    .click();
  await expect(title(page, "Storage")).toBeVisible();
});

test("without a problem, the page starts with the messages", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/activity");
  const problem = page.getByRole("link", { name: /^Disk nvme1n1/ });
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
  await expect(page.getByText("All is well")).toHaveCount(0);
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
