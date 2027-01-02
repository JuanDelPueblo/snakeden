import type { Page } from "@playwright/test";
import type { Alert } from "../src/core/types.ts";
import { expect, logIn, speakForDen, test, title } from "./app.ts";

// They need the service worker.
test.use({ serviceWorkers: "allow" });

const settingsTab = (page: Page, name: "General") =>
  page
    .getByRole("navigation", { name: "Settings sections" })
    .getByRole("link", { name, exact: true });

/** Browsers for tests can't reach a push service, so these parts of the browser are made up. */
async function pretendPush(page: Page) {
  await page.addInitScript(() => {
    let permission: NotificationPermission = "default";
    let subscription: PushSubscription | null = null;
    // As if this browser had agreed before, under a key that the den doesn't have anymore.
    if (localStorage.getItem("old-key")) {
      permission = "granted";
      const endpoint = "https://fcm.googleapis.com/fcm/send/old";
      subscription = {
        endpoint,
        options: { applicationServerKey: new Uint8Array(65).buffer },
        async unsubscribe() {
          subscription = null;
          return true;
        },
      } as unknown as PushSubscription;
    }
    Object.defineProperty(Notification, "permission", {
      get: () => permission,
    });
    Notification.requestPermission = async () => {
      sessionStorage.setItem("asked", "yes");
      permission = "granted";
      return permission;
    };
    const base64 = (bytes: ArrayBuffer | Uint8Array<ArrayBuffer>) =>
      btoa(String.fromCharCode(...new Uint8Array(bytes)))
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replaceAll("=", "");
    Object.assign(PushManager.prototype, {
      getSubscription: async () => subscription,
      async subscribe({
        applicationServerKey,
      }: {
        applicationServerKey: string;
      }) {
        const { publicKey } = await crypto.subtle.generateKey(
          { name: "ECDH", namedCurve: "P-256" },
          true,
          ["deriveBits"],
        );
        const endpoint = `https://fcm.googleapis.com/fcm/send/${crypto.randomUUID()}`;
        const keys = {
          p256dh: base64(await crypto.subtle.exportKey("raw", publicKey)),
          auth: base64(crypto.getRandomValues(new Uint8Array(16))),
        };
        subscription = {
          endpoint,
          options: {
            applicationServerKey: Uint8Array.from(
              atob(
                applicationServerKey.replaceAll("-", "+").replaceAll("_", "/"),
              ),
              (letter) => letter.charCodeAt(0),
            ).buffer,
          },
          toJSON: () => ({ endpoint, keys }),
          async unsubscribe() {
            subscription = null;
            return true;
          },
        } as unknown as PushSubscription;
        return subscription;
      },
    });
  });
}

test("notifications are asked for after a tap, and a device can be renamed and turned off", async ({
  page,
  isMobile,
}) => {
  await pretendPush(page);
  await logIn(page, "/settings/notifications");
  const start = page.getByRole("button", { name: "Turn on notifications" });
  await expect(start).toBeEnabled();
  expect(await page.evaluate(() => sessionStorage.getItem("asked"))).toBeNull();
  await start.click();
  await expect(page.getByText("Notifications are on")).toBeVisible();

  const own = page.getByRole("listitem").filter({ hasText: "This device" });
  await own.getByRole("button", { name: /^More for/ }).click();
  await page.getByRole("menuitem", { name: "Rename device" }).click();
  const name = isMobile ? "Test phone" : "Test laptop";
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByRole("button", { name: "Save name" }).click();
  await expect(own).toContainText(name);

  // Its row says all there is to say, so the question whether to turn them on is gone.
  await expect(start).toBeHidden();
  const isOn = own.getByRole("switch", { name: `Notifications on ${name}` });
  await isOn.click();
  await expect(isOn).not.toBeChecked();

  await own.getByRole("button", { name: `More for ${name}` }).click();
  await page.getByRole("menuitem", { name: "Remove device" }).click();
  await page
    .getByRole("alertdialog", { name: `Remove ${name}?` })
    .getByRole("button", { name: "Remove device" })
    .click();
  await expect(own).toBeHidden();
  await expect(start).toBeVisible();
});

test("a browser with an old key subscribes again when the app opens", async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem("old-key", "yes"));
  await pretendPush(page);
  await page.route("**/api/notifications/devices", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ json: { id: "renewed", name: "This one", push: true } })
      : route.fallback(),
  );
  const sent = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      request.url().endsWith("/api/notifications/devices"),
  );
  await logIn(page, "/apps");
  expect((await sent).postDataJSON()).toMatchObject({
    isRenewal: true,
    replaces: expect.stringMatching(/^[0-9a-f]{32}$/),
    subscription: { endpoint: expect.not.stringMatching(/\/old$/) },
  });
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("push-device")))
    .toBe("renewed");
});

test("a device whose notifications ended says so and offers what helps", async ({
  page,
}) => {
  await pretendPush(page);
  await logIn(page, "/settings/notifications");
  await page.getByRole("button", { name: "Turn on notifications" }).click();
  const list = page.getByRole("list", { name: "Devices with notifications" });
  await expect(list).toContainText("This device, added");

  // The browser forgets its subscription, and the push service has told the den.
  const path = "**/api/notifications/devices";
  const own = await page.evaluate(() => localStorage.getItem("push-device"));
  await page.route(path, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    const devices = (await response.json()) as { id: string; name: string }[];
    const ended = ({ id, name }: { id: string; name: string }) =>
      id === own || name === "Kitchen tablet";
    await route.fulfill({
      json: devices.map((one) => (ended(one) ? { ...one, ended: true } : one)),
    });
  });
  await page.reload();
  const row = list.getByRole("listitem");
  const here = row.filter({ hasText: "This device no longer gets" });
  await expect(here).toHaveCount(1);
  await expect(here.getByRole("switch")).toHaveCount(0);
  const other = row.filter({ hasText: "Kitchen tablet" });
  await expect(other).toContainText("No longer gets notifications.");
  await other.getByRole("button", { name: "Remove Kitchen tablet" }).click();
  await page
    .getByRole("alertdialog", { name: "Remove Kitchen tablet?" })
    .getByRole("button", { name: "Cancel" })
    .click();

  await here.getByRole("button", { name: "Turn on notifications" }).click();
  await expect(list).toContainText("This device, added");
  // The new subscription took the place of the old one. Other tests share the list.
  const devices = await page.request.get("/api/notifications/devices");
  const ids = ((await devices.json()) as { id: string }[]).map(({ id }) => id);
  expect(ids).toContain(
    await page.evaluate(() => localStorage.getItem("push-device")),
  );
  expect(ids).not.toContain(own);

  // A final device refresh can still be reading its response when the page closes.
  await page.unrouteAll({ behavior: "wait" });
});

test("logging out turns notifications off on this device", async ({ page }) => {
  await pretendPush(page);
  await logIn(page, "/settings/notifications");
  await page.getByRole("button", { name: "Turn on notifications" }).click();
  await expect(page.getByText("This device, added just now")).toBeVisible();
  // On a phone it covers the button below, and it stays for as long as the mouse is on it.
  await page.getByLabel("Close message").click();
  await expect(page.getByText("Notifications are on")).toBeHidden();
  await settingsTab(page, "General").click();
  const removed = page.waitForResponse("/api/notifications/devices/remove");
  await page.getByRole("button", { name: "Log out" }).click();
  expect((await removed).status()).toBe(204);
  await expect(title(page, "Log in to SnakeDen")).toBeVisible();
});

test("logging out clears the screen although the browser can't turn notifications off", async ({
  page,
}) => {
  await pretendPush(page);
  await page.addInitScript(() => {
    ServiceWorkerRegistration.prototype.getNotifications = async () =>
      [
        { close: () => sessionStorage.setItem("closed", "yes") },
      ] as unknown as Notification[];
  });
  await logIn(page, "/settings/notifications");
  await page.getByRole("button", { name: "Turn on notifications" }).click();
  await expect(page.getByText("This device, added just now")).toBeVisible();
  await page.getByLabel("Close message").click();
  await page.evaluate(async () => {
    const { pushManager } = await navigator.serviceWorker.ready;
    Object.assign((await pushManager.getSubscription())!, {
      unsubscribe: () => Promise.reject(new DOMException("No", "AbortError")),
    });
  });
  await settingsTab(page, "General").click();
  await page.getByRole("button", { name: "Log out" }).click();
  await expect(title(page, "Log in to SnakeDen")).toBeVisible();
  expect(await page.evaluate(() => sessionStorage.getItem("closed"))).toBe(
    "yes",
  );
});

test("a browser that blocks notifications is explained until it is allowed", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(Notification, "permission", {
      get: () => sessionStorage.getItem("permission") ?? "denied",
    });
  });
  await logIn(page, "/settings/notifications");
  await expect(page.getByText("This browser blocks")).toBeVisible();
  await expect(page.getByText("allow notifications.")).toBeVisible();

  // Another window changes the permission, and then the person comes back.
  await page.evaluate(() => {
    sessionStorage.setItem("permission", "default");
    dispatchEvent(new Event("focus"));
  });
  await expect(
    page.getByRole("button", { name: "Turn on notifications" }),
  ).toBeVisible();
});

test("a new message arrives by itself and can be marked as read", async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile, "Both sizes share one inbox.");
  // The pretend homelab sends it 20 seconds after its start.
  test.setTimeout(60_000);
  await logIn(page, "/activity");
  await page.getByRole("button", { name: "Source: all" }).click();
  await page.getByRole("menuitemradio", { name: "doorbell" }).click();
  const message = page.getByRole("button", {
    name: "Unread: Someone is at the front door",
  });
  await expect(message).toBeVisible({ timeout: 40_000 });
  const markAll = page.getByRole("button", { name: "Mark all as read" });
  await markAll.click();
  await expect(message).toBeHidden();
  await expect(markAll).toBeDisabled();
  await expect(page.getByText("Someone is at the front door")).toBeVisible();
});

test("a message shows its whole text with links, also on its own page", async ({
  page,
}) => {
  await logIn(page, "/activity");
  await page.getByRole("button", { name: "Source: all" }).click();
  await page.getByRole("menuitemradio", { name: "backups" }).click();
  await page.getByRole("button", { name: /laptop hasn't been/ }).click();
  const link = page.getByRole("link", { name: /wiki/ });
  await expect(link).toHaveAttribute(
    "href",
    "https://example.com/wiki/Backups_(laptop)",
  );
  await expect(link).toHaveAttribute("target", "_blank");

  const id = await page.evaluate(async () => {
    const response = await fetch("/api/notifications?source=topic:backups");
    const { notifications } = (await response.json()) as {
      notifications: { id: number; title: string }[];
    };
    return notifications.find(({ title }) => title.includes("laptop"))?.id;
  });
  await page.goto(`/notifications/${id}`);
  await expect(
    title(page, "The laptop hasn't been backed up for 14 days"),
  ).toBeVisible();
  await expect(link).toBeVisible();
  await page.getByRole("link", { name: "Activity" }).first().click();
  await expect(title(page, "Activity")).toBeVisible();
});

test("a page in the background doesn't mark its message as read", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(document, "visibilityState", {
      get: () => sessionStorage.getItem("visibility") ?? "hidden",
    });
  });
  const notification = {
    id: 1,
    source: "alerts",
    level: "warning",
    title: "A pool needs you",
    at: new Date().toISOString(),
    read: false,
  };
  await page.route("**/api/notifications/one?*", (route) =>
    route.fulfill({ json: notification }),
  );
  const marked: string[] = [];
  await page.route("**/api/notifications/read", (route) => {
    marked.push(route.request().postData() ?? "");
    return route.fulfill({ status: 204 });
  });
  await logIn(page, "/notifications/1");
  await expect(title(page, "A pool needs you")).toBeVisible();
  await page.waitForTimeout(500);
  expect(marked).toEqual([]);

  await page.evaluate(() => {
    sessionStorage.setItem("visibility", "visible");
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(() => marked).toEqual(['{"ids":[1]}']);
});

test("a notification leads to the same place as the row of its problem", async ({
  page,
}) => {
  const since = new Date().toISOString();
  const machineId = "home-server";
  const about = { source: "agent:home-server", since };
  const alerts: Alert[] = [
    {
      ...{ ...about, level: "critical", id: "silent", machineId, part: "dns" },
      ...{ title: "DNS at home is down", appId: "home-server/pi-hole" },
    },
    {
      ...{ ...about, level: "warning", id: "full", machineId },
      ...{ title: "Pool tank is almost full", isAboutStorage: true },
      poolId: "home-server/tank",
    },
  ];
  const say = await speakForDen(page);
  let shown = alerts[0]!;
  await page.route("**/api/notifications/one?*", (route) => {
    const { id: alertId, appId, title, level } = shown;
    const entry = { id: 1, source: "alerts", at: since, read: true };
    return route.fulfill({
      json: { ...entry, alertId, appId, machineId, title, level },
    });
  });
  for (const [index, name, region] of [
    [0, "Open Home server", "DNS at home"],
    [1, "Open storage", "tank"],
  ] as const) {
    shown = alerts[index]!;
    await logIn(page, "/notifications/1");
    await say("/api/events", "state", { alerts });
    await page.getByRole("link", { name }).click();
    await expect(
      page.getByRole("region", { name: region, exact: true }),
    ).toBeInViewport();
  }
});

test("the switch of a source stays where it was put", async ({
  page,
  isMobile,
}) => {
  await logIn(page, "/settings/notifications");
  const name = isMobile ? "Changes" : "Other alerts";
  const source = page.getByRole("switch", { name });
  await expect(source).toBeChecked();
  await source.click();
  await expect(source).not.toBeChecked();
  await page.reload();
  await expect(source).not.toBeChecked();
  await source.click();
  await expect(source).toBeChecked();
  await expect(source).toBeEnabled();
});

test("a message isn't called missing while the app still connects", async ({
  page,
}) => {
  await page.route("**/api/notifications/one?*", (route) =>
    route.fulfill({
      json: {
        id: 1,
        source: "alerts",
        level: "warning",
        title: "A pool needs you",
        at: new Date().toISOString(),
        read: true,
      },
    }),
  );
  await logIn(page);
  await expect(page.getByText("Jellyfin").first()).toBeVisible();
  await page.route("**/api/events", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.continue();
  });
  await page.addInitScript(() => {
    const look = () => {
      if (document.body?.innerText.includes("without a connection")) {
        Object.assign(globalThis, { warned: true });
      }
    };
    new MutationObserver(look).observe(document, {
      childList: true,
      subtree: true,
    });
  });
  await page.goto("/notifications/1");
  await expect(title(page, "Notification")).toBeVisible();
  await expect(title(page, "A pool needs you")).toBeVisible();
  expect(await page.evaluate(() => "warned" in globalThis)).toBe(false);

  // It does say so when the connection stays away.
  await page.unroute("**/api/events");
  await page.route("**/api/events", () => {});
  await page.goto("/notifications/1");
  await expect(page.getByText("without a connection")).toBeVisible();
});

test("a log-out that can't reach the den leaves notifications on", async ({
  page,
  context,
}) => {
  await pretendPush(page);
  await logIn(page, "/settings/notifications");
  await page.getByRole("button", { name: "Turn on notifications" }).click();
  await expect(page.getByText("This device, added just now")).toBeVisible();
  await page.getByLabel("Close message").click();
  await settingsTab(page, "General").click();
  const isOn = () =>
    page.evaluate(async () => {
      const registration = await navigator.serviceWorker.ready;
      return (await registration.pushManager.getSubscription()) !== null;
    });

  await context.setOffline(true);
  await page.getByRole("button", { name: "Log out" }).click();
  await expect(page.getByText("Couldn't reach the server.")).toBeVisible();
  await expect(page.getByText("may still get notifications")).toHaveCount(0);
  await expect(title(page, "Settings")).toBeVisible();
  expect(await isOn()).toBe(true);

  await context.setOffline(false);
  await expect(page.getByText("Not connected.")).toBeHidden();
  await page.getByLabel("Close message").first().click();
  await page.getByRole("button", { name: "Log out" }).click();
  await expect(title(page, "Log in to SnakeDen")).toBeVisible();
  expect(await isOn()).toBe(false);
});

test("a topic is added, tested, muted and removed", async ({ page }, {
  project,
}) => {
  // All tests share one den.
  const topic = `radarr-${project.name}`;
  await logIn(page, "/activity");
  await page.getByRole("link", { name: "Notification settings" }).click();
  await expect(title(page, "Settings")).toBeFocused();
  await expect(
    page.getByRole("region", { name: "Notifications", exact: true }),
  ).toBeInViewport();
  const card = page.getByRole("region", { name: "Topics" });
  await card.getByRole("button", { name: "Add topic" }).click();

  const dialog = page.getByRole("dialog", { name: "Add topic" });
  const name = dialog.getByLabel("Name in ntfy");
  const add = dialog.getByRole("button", { name: "Add topic" });
  await name.fill("private");
  await add.click();
  await expect(dialog.getByRole("alert")).toContainText("can't read private");
  await name.fill(topic);
  await add.click();
  await expect(dialog).toBeHidden();
  const row = card.getByRole("listitem").filter({ hasText: topic });
  await expect(row).toContainText("No messages yet");

  const connectButton = row.getByRole("button", { name: "Connect an app" });
  await expect(connectButton).toBeFocused();
  await expect(connectButton).toBeInViewport();
  await connectButton.click();
  const connect = page.getByRole("dialog", {
    name: `Send messages to ${topic}`,
  });
  await expect(connect).toContainText(`https://ntfy.example.com/${topic}`);
  await connect.getByRole("button", { name: "Close" }).click();

  const isOn = row.getByRole("switch", { name: `Notifications for ${topic}` });
  await isOn.click();
  await expect(isOn).not.toBeChecked();
  const more = row.getByRole("button", { name: `More for ${topic}` });
  await more.click();
  await page.getByRole("menuitem", { name: "Send test message" }).click();
  await expect(page.getByText(`Test message sent to ${topic}`)).toBeVisible();
  await expect(row).toContainText("Last message");
  await page.reload();
  await expect(isOn).not.toBeChecked();

  await more.click();
  await page.getByRole("menuitem", { name: "Remove topic" }).click();
  await page
    .getByRole("alertdialog", { name: `Remove "${topic}" from SnakeDen?` })
    .getByRole("button", { name: "Remove topic" })
    .click();
  await expect(row).toBeHidden();
});

test("the keyboard keeps its place after a test message", async ({ page }) => {
  await logIn(page, "/settings#topics");
  const more = page.getByRole("button", { name: "More for cameras" });
  await more.focus();
  await page.keyboard.press("Enter");
  await page.getByRole("menuitem", { name: "Send test message" }).focus();
  await page.keyboard.press("Enter");
  await expect(page.getByText("Test message sent to cameras")).toBeVisible();
  await expect(more).toBeFocused();
});

test("a topic that is left out says why, and offers no test", async ({
  page,
}) => {
  const problem = "ntfy can't have a topic with this name. Remove it.";
  await page.route("**/api/notifications/topics", (route) =>
    route.fulfill({
      json: {
        ...{ isSetUp: true, address: "https://ntfy.example.com" },
        topics: [{ name: "app", problem }],
      },
    }),
  );
  await logIn(page, "/settings#topics");
  const card = page.getByRole("region", { name: "Topics" });
  await expect(card).toContainText(problem);
  await card.getByRole("button", { name: "More for app" }).click();
  await expect(
    page.getByRole("menuitem", { name: "Remove topic" }),
  ).toBeVisible();
  await expect(
    page.getByRole("menuitem", { name: "Send test message" }),
  ).toHaveCount(0);
});

test("where the den may only read, a test message leads to the way for apps", async ({
  page,
}) => {
  await logIn(page, "/settings#topics");
  await page.getByRole("button", { name: "More for backups" }).click();
  await page.getByRole("menuitem", { name: "Send test message" }).click();
  const connect = page.getByRole("dialog", {
    name: "Send messages to backups",
  });
  await expect(connect).toContainText("own token can only read");
});

test("without ntfy, the settings say what to do", async ({ page }) => {
  await page.route("**/api/notifications/topics", (route) =>
    route.fulfill({ json: { isSetUp: false, topics: [] } }),
  );
  await logIn(page, "/settings/notifications");
  const card = page.getByRole("region", { name: "Topics" });
  await expect(card).toContainText("NTFY_URL");
  await expect(card.getByRole("button")).toHaveCount(0);
});

test("the notification switches say which devices they reach", async ({
  page,
}) => {
  const addedAt = new Date().toISOString();
  let devices = [
    { id: "one", name: "Kitchen tablet", push: true, addedAt },
    { id: "two", name: "Office laptop", push: false, addedAt },
  ];
  await page.route("**/api/notifications/devices", (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ json: devices })
      : route.fallback(),
  );
  await page.route("**/api/notifications/devices/change", async (route) => {
    const { id, push } = route.request().postDataJSON() as {
      id: string;
      push: boolean;
    };
    devices = devices.map((one) => (one.id === id ? { ...one, push } : one));
    await route.fulfill({ json: devices.find((one) => one.id === id) });
  });
  await logIn(page, "/settings/notifications");
  const kitchen = page.getByRole("switch", {
    name: "Notifications on Kitchen tablet",
  });
  await expect(kitchen).toBeChecked();
  await expect(
    page.getByText("Choose which alerts to send to all enabled devices."),
  ).toBeVisible();
  await kitchen.click();
  await expect(kitchen).not.toBeChecked();
  await expect(
    page.getByText("No devices are receiving notifications"),
  ).toBeVisible();
});

test("devices with the same name are identified before removal", async ({
  page,
}) => {
  await page.route("**/api/notifications/devices", (route) =>
    route.fulfill({
      json: [
        {
          id: "a",
          name: "Tablet",
          push: true,
          addedAt: "2026-04-02T13:41:00Z",
        },
        {
          id: "b",
          name: "Tablet",
          push: false,
          addedAt: "2026-03-04T10:00:00Z",
        },
      ],
    }),
  );
  await logIn(page, "/settings/notifications");
  const devices = page.getByRole("list", {
    name: "Devices with notifications",
  });
  const menus = devices.getByRole("button", { name: /More for Tablet/ });
  await expect(menus).toHaveCount(2);
  const first = await menus.first().getAttribute("aria-label");
  expect(first).not.toEqual(await menus.last().getAttribute("aria-label"));
  for (const [index, reason] of [
    [0, "No devices will receive notifications"],
    [1, "Notifications are off"],
  ] as const) {
    const row = devices.getByRole("listitem").nth(index);
    const added = await row
      .getByText(/^Added/)
      .first()
      .innerText();
    await menus.nth(index).click();
    await page.getByRole("menuitem", { name: "Remove device" }).click();
    const dialog = page.getByRole("alertdialog", { name: "Remove Tablet?" });
    await expect(dialog).toContainText(added);
    await expect(dialog).toContainText(reason);
    await dialog.getByRole("button", { name: "Cancel" }).click();
  }
});
