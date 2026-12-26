import type { Locator, Page } from "@playwright/test";
import type { Notification } from "../src/features/notifications/shared.ts";
import { expect, logIn, speakForDen, test, title } from "./app.ts";

const notification = (
  id: number,
  name: string,
  more: Partial<Notification> = {},
): Notification => ({
  id,
  source: "topic:backups",
  level: "info",
  title: name,
  at: new Date(Date.UTC(2026, 0, id)).toISOString(),
  read: false,
  ...more,
});

/** Serves the pages and mutations of the inbox without touching the shared den. */
async function mockInbox(page: Page, initial: Notification[], pageSize = 50) {
  const entries = initial.map((one) => ({ ...one }));
  const dismissed = new Set<number>();
  let revision = 100;
  const dismissBodies: unknown[] = [];
  const clearBodies: unknown[] = [];
  const readBodies: unknown[] = [];
  const listUrls: URL[] = [];
  const cursor = (one: Notification) => `${Date.parse(one.at)}-${one.id}`;
  const unread = () =>
    entries.filter((one) => !one.read && !dismissed.has(one.id)).length;

  await page.route(/\/api\/notifications(?:\?.*)?$/, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const url = new URL(route.request().url());
    listUrls.push(url);
    const inbox = url.searchParams.get("inbox") === "1";
    const source = url.searchParams.get("source");
    const before = url.searchParams.get("before");
    const sorted = entries
      .filter(
        (one) =>
          (!inbox || !dismissed.has(one.id)) &&
          (!source || one.source === source),
      )
      .toSorted((a, b) => Date.parse(b.at) - Date.parse(a.at) || b.id - a.id);
    const index = before
      ? sorted.findIndex((one) => cursor(one) === before)
      : -1;
    const start = before ? (index < 0 ? sorted.length : index + 1) : 0;
    const placed = sorted.slice(start, start + pageSize);
    const last = placed.at(-1);
    const next =
      start + pageSize < sorted.length && last ? cursor(last) : undefined;
    await route.fulfill({
      json: { notifications: placed, ...(next && { next }) },
    });
  });

  await page.route("**/api/notifications/read", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const body = route.request().postDataJSON() as { ids?: number[] };
    readBodies.push(body);
    for (const one of entries) {
      if (body.ids?.includes(one.id)) one.read = true;
    }
    revision += 1;
    await route.fulfill({ status: 204 });
  });

  await page.route("**/api/notifications/dismiss", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    const body = route.request().postDataJSON() as { id: number };
    dismissBodies.push(body);
    for (const one of entries) {
      if (one.id === body.id) one.read = true;
    }
    if (!dismissed.has(body.id)) {
      dismissed.add(body.id);
      revision += 1;
    }
    await route.fulfill({ status: 204 });
  });

  await page.route("**/api/notifications/clear", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    clearBodies.push(route.request().postDataJSON());
    for (const one of entries) {
      one.read = true;
      dismissed.add(one.id);
    }
    revision += 1;
    await route.fulfill({ status: 204 });
  });

  return {
    entries,
    dismissed,
    dismissBodies,
    clearBodies,
    readBodies,
    listUrls,
    unread,
    state: () => ({ unread: unread(), revision }),
  };
}

test("reading a message expands it and leaves it in the Inbox", async ({
  page,
}) => {
  const say = await speakForDen(page);
  const mock = await mockInbox(page, [
    notification(1, "The laptop hasn't been backed up for 14 days", {
      source: "topic:backups",
      text: "The last backup is older than 14 days.",
      links: [
        { label: "Open the backup guide", url: "https://example.com/guide" },
      ],
      at: "2026-01-02T10:00:00.000Z",
    }),
    notification(2, "Someone is at the front door", {
      source: "topic:doorbell",
      at: "2026-01-01T10:00:00.000Z",
    }),
  ]);
  await logIn(page, "/inbox");
  await say("/api/events", "state", { notifications: mock.state() });
  const main = page.getByRole("main");

  await expect(
    page.getByRole("link", { name: "Inbox, 2 unread", exact: true }),
  ).toBeVisible();
  await expect(
    main.getByRole("link", {
      name: "Notification history in Activity",
      exact: true,
    }),
  ).toBeVisible();
  await expect(main.getByRole("button", { name: /^Source:/ })).toHaveCount(0);
  await expect(
    main.getByRole("button", { name: "Mark all as read" }),
  ).toHaveCount(0);

  const row = main
    .locator("button[aria-expanded]")
    .filter({ hasText: "The laptop hasn't been backed up for 14 days" });
  await expect(row).toHaveAccessibleName(
    /Unread: The laptop hasn't been backed up for 14 days/,
  );
  const read = page.waitForResponse((response) =>
    response.url().endsWith("/api/notifications/read"),
  );
  await row.click();
  expect((await read).status()).toBe(204);
  expect(mock.readBodies).toEqual([{ ids: [1] }]);
  expect(mock.dismissBodies).toEqual([]);
  await expect(row).toHaveAttribute("aria-expanded", "true");
  await expect(
    main.getByRole("link", { name: /Open the backup guide/ }),
  ).toBeVisible();

  await say("/api/events", "state", { notifications: mock.state() });
  await expect(
    page.getByRole("link", { name: "Inbox, 1 unread", exact: true }),
  ).toBeVisible();
  await expect(row).not.toHaveAccessibleName(/Unread:/);
  await expect(row).toHaveAttribute("aria-expanded", "true");
  await expect(
    main.getByText("The laptop hasn't been backed up for 14 days"),
  ).toBeVisible();
  await expect(
    main.getByRole("button", {
      name: "Dismiss The laptop hasn't been backed up for 14 days",
    }),
  ).toBeVisible();
});

test("notification controls stay centered and the row highlight covers the whole message", async ({
  page,
  isMobile,
}) => {
  const title = "The washing machine finished its cycle";
  const text =
    "The wash finished 10 minutes ago. Open the laundry room camera to check whether the door is still locked.";
  const say = await speakForDen(page);
  const mock = await mockInbox(page, [
    notification(3, title, {
      source: "topic:laundry",
      text,
      at: "2026-01-03T10:00:00.000Z",
    }),
  ]);
  await logIn(page, "/inbox");
  await say("/api/events", "state", { notifications: mock.state() });
  const main = page.getByRole("main");
  const item = main.getByRole("listitem").filter({ hasText: title });
  const toggle = item.locator("button[aria-expanded]");
  const dismiss = item.getByRole("button", { name: `Dismiss ${title}` });
  const chevron = toggle.locator("svg.lucide-chevron-down");
  const close = dismiss.locator("svg.lucide-x");
  const centerY = async (locator: Locator) => {
    const box = await locator.boundingBox();
    expect(box).not.toBeNull();
    return box!.y + box!.height / 2;
  };
  const expectCentered = async () => {
    const chevronY = await centerY(chevron);
    const closeY = await centerY(close);
    expect(Math.abs(chevronY - closeY)).toBeLessThanOrEqual(1);
  };

  await expect(item).toBeVisible();
  await expectCentered();

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  const body = item.getByText(text, { exact: true });
  await expect(body).toBeVisible();
  await expectCentered();

  if (isMobile) return;
  const background = (locator: Locator) =>
    locator.evaluate((one) => getComputedStyle(one).backgroundColor);
  const settle = (locator: Locator) =>
    locator.evaluate(async (one) => {
      await Promise.allSettled(
        one.getAnimations({ subtree: true }).map((one) => one.finished),
      );
    });
  await page.mouse.move(0, 0);
  await settle(item);
  const resting = await background(item);
  const toggleResting = await background(toggle);

  let highlighted: string | undefined;
  for (const target of [toggle, body, dismiss]) {
    await target.hover();
    await settle(item);
    const rowColor = await background(item);
    expect(rowColor).not.toBe(resting);
    if (highlighted === undefined) highlighted = rowColor;
    else expect(rowColor).toBe(highlighted);
    expect(await background(toggle)).toBe(toggleResting);
  }
});

test("dismissing removes one message, drops the badge, and keeps it in Activity", async ({
  page,
}) => {
  const say = await speakForDen(page);
  const mock = await mockInbox(page, [
    notification(11, "Pool pump stopped", {
      source: "alerts",
      level: "warning",
      at: "2026-01-02T10:00:00.000Z",
    }),
    notification(12, "Backup finished", {
      source: "topic:backups",
      read: true,
      at: "2026-01-01T10:00:00.000Z",
    }),
  ]);
  await logIn(page, "/inbox");
  await say("/api/events", "state", { notifications: mock.state() });
  const main = page.getByRole("main");

  await expect(
    page.getByRole("link", { name: "Inbox, 1 unread", exact: true }),
  ).toBeVisible();
  const backup = main
    .locator("button[aria-expanded]")
    .filter({ hasText: "Backup finished" });
  await expect(backup).toBeVisible();
  const dismiss = main.getByRole("button", {
    name: "Dismiss Pool pump stopped",
  });
  await expect(dismiss).toBeVisible();
  await expect(page.getByRole("alertdialog")).toHaveCount(0);

  const dismissed = page.waitForResponse((response) =>
    response.url().endsWith("/api/notifications/dismiss"),
  );
  await dismiss.focus();
  await page.keyboard.press("Enter");
  expect((await dismissed).status()).toBe(204);
  expect(mock.dismissBodies).toEqual([{ id: 11 }]);
  expect(mock.readBodies).toEqual([]);

  await expect(
    main
      .locator("button[aria-expanded]")
      .filter({ hasText: "Pool pump stopped" }),
  ).toHaveCount(0);
  await expect(backup).toBeFocused();
  await expect(
    main.getByText("Dismissed messages remain in Activity."),
  ).toBeVisible();

  await say("/api/events", "state", { notifications: mock.state() });
  const header = page.getByRole("banner");
  await expect(
    header.getByRole("link", { name: "Inbox", exact: true }),
  ).toBeVisible();
  await expect(header.getByRole("link", { name: /unread/ })).toHaveCount(0);

  await main
    .getByRole("link", {
      name: "Notification history in Activity",
      exact: true,
    })
    .click();
  await expect(page).toHaveURL(/\/activity$/);
  await expect(title(page, "Activity")).toBeVisible();
  const history = page.getByRole("main");
  await expect(
    history.getByRole("button", { name: /Pool pump stopped/ }),
  ).toBeVisible();
  await expect(
    history.getByRole("button", { name: "Source: all" }),
  ).toBeVisible();
  await expect(
    history.getByRole("button", { name: "Mark all as read" }),
  ).toBeVisible();
});

test("Clear all clears every message including unloaded ones and keeps history and problems", async ({
  page,
}) => {
  const say = await speakForDen(page);
  const mock = await mockInbox(
    page,
    [
      notification(21, "Newest message", {
        source: "alerts",
        level: "warning",
        at: "2026-01-03T10:00:00.000Z",
      }),
      notification(22, "Middle message", {
        source: "alerts",
        level: "warning",
        read: true,
        at: "2026-01-02T10:00:00.000Z",
      }),
      notification(23, "Oldest message", {
        source: "alerts",
        level: "warning",
        read: true,
        at: "2026-01-01T10:00:00.000Z",
      }),
    ],
    2,
  );
  await logIn(page, "/inbox");
  await say("/api/events", "state", { notifications: mock.state() });
  const main = page.getByRole("main");

  await expect(
    main.getByRole("list", { name: "Inbox messages" }).getByRole("listitem"),
  ).toHaveCount(2);
  await expect(main.getByRole("button", { name: "Show older" })).toBeVisible();
  await expect(
    main.getByRole("button", { name: /Oldest message/ }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("link", { name: "Inbox, 1 unread", exact: true }),
  ).toBeVisible();
  expect(
    mock.listUrls.some((url) => url.searchParams.get("inbox") === "1"),
  ).toBe(true);

  const clear = main.getByRole("button", { name: "Clear all" });
  await expect(clear).toBeEnabled();
  const cleared = page.waitForResponse((response) =>
    response.url().endsWith("/api/notifications/clear"),
  );
  await clear.click();
  expect((await cleared).status()).toBe(204);
  expect(mock.clearBodies).toEqual([{}]);
  expect(mock.dismissBodies).toEqual([]);

  await expect(main.getByText("Inbox is empty")).toBeVisible();
  await expect(title(page, "Inbox")).toBeFocused();
  await expect(page.getByText("Inbox cleared")).toBeVisible();
  expect(mock.dismissed.size).toBe(3);

  await say("/api/events", "state", { notifications: mock.state() });
  const header = page.getByRole("banner");
  await expect(
    header.getByRole("link", { name: "Inbox", exact: true }),
  ).toBeVisible();
  await expect(header.getByRole("link", { name: /unread/ })).toHaveCount(0);
  await expect(main.getByRole("list", { name: "Inbox messages" })).toHaveCount(
    0,
  );
  await expect(main.getByText("Inbox is empty")).toBeVisible();

  await main
    .getByRole("link", {
      name: "Notification history in Activity",
      exact: true,
    })
    .click();
  await expect(page).toHaveURL(/\/activity$/);
  await expect(title(page, "Activity")).toBeVisible();
  const history = page.getByRole("main");
  await expect(
    history.getByRole("button", { name: /Newest message/ }),
  ).toBeVisible();
  await expect(
    history.getByRole("button", { name: /Middle message/ }),
  ).toBeVisible();
  await expect(
    history.getByRole("button", { name: /Oldest message/ }),
  ).toHaveCount(0);
  await expect(
    history.getByRole("button", { name: "Source: all" }),
  ).toBeVisible();
  await expect(
    history.getByRole("button", { name: "Mark all as read" }),
  ).toBeVisible();
  await history.getByRole("button", { name: "Show older" }).click();
  await expect(
    history.getByRole("button", { name: /Oldest message/ }),
  ).toBeVisible();

  await history.getByRole("link", { name: /^Problems/ }).click();
  await expect(page).toHaveURL(/\/activity\/problems$/);
  await expect(
    page.getByRole("link", {
      name: "Disk nvme1n1 in pool fast has failed",
    }),
  ).toBeVisible();
});

test("the Inbox fits a narrow phone with long notifications", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const say = await speakForDen(page);
  const longTitle =
    "A very long notification title that keeps going and should wrap neatly without pushing anything off the screen";
  const mock = await mockInbox(page, [
    notification(31, longTitle, {
      source: "topic:backups-with-a-long-source-name",
      text: "A long preview with https://example.com/a/very/long/address/that/does/not/fit/on/a/phone/screen and more words to wrap.",
      links: [
        {
          label: "A long link label for the guide",
          url: "https://example.com/a/very/long/guide",
        },
      ],
      at: "2026-01-05T10:00:00.000Z",
    }),
  ]);
  await logIn(page, "/inbox");
  await say("/api/events", "state", { notifications: mock.state() });
  const main = page.getByRole("main");

  const row = main
    .locator("button[aria-expanded]")
    .filter({ hasText: "A very long notification title" });
  await expect(row).toBeVisible();
  const dismiss = main.getByRole("button", {
    name: /^Dismiss A very long notification title/,
  });
  await expect(dismiss).toBeVisible();
  const box = await dismiss.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.x + box!.width).toBeLessThanOrEqual(320);
  await expect(
    main.getByRole("link", {
      name: "Notification history in Activity",
      exact: true,
    }),
  ).toBeVisible();
  await expect(main.getByRole("button", { name: "Clear all" })).toBeVisible();

  await row.click();
  await expect(
    main.getByRole("link", { name: /A long link label for the guide/ }),
  ).toBeVisible();
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
});
test("a failed Clear all can be retried and a new message appears without reopening the Inbox", async ({
  page,
}) => {
  const say = await speakForDen(page);
  const mock = await mockInbox(page, [notification(21, "Photos backed up")]);
  await logIn(page, "/inbox");
  await say("/api/events", "state", { notifications: mock.state() });
  const clear = page.getByRole("button", { name: "Clear all" });
  const original = page.getByRole("button", {
    name: "Dismiss Photos backed up",
  });
  await expect(original).toBeVisible();
  await page.route(
    "**/api/notifications/clear",
    (route) =>
      route.fulfill({
        status: 503,
        json: { problem: "Couldn't clear the Inbox. Try again." },
      }),
    { times: 1 },
  );
  await clear.click();
  await expect(
    page.getByText("Couldn't clear the Inbox. Try again."),
  ).toBeVisible();
  await expect(original).toBeVisible();
  await expect(clear).toBeEnabled();
  await clear.click();
  await expect(page.getByText("Inbox is empty")).toBeVisible();
  mock.entries.push(notification(22, "The server is on battery"));
  const { revision, unread } = mock.state();
  await say("/api/events", "state", {
    notifications: { unread, revision: revision + 1 },
  });
  await expect(
    page.getByRole("button", { name: "Dismiss The server is on battery" }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Inbox, 1 unread" }),
  ).toBeVisible();
  await expect(original).toHaveCount(0);
});
