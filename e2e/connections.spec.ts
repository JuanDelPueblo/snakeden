import type { Page } from "@playwright/test";
import type { Connection } from "../src/core/types.ts";
import type { ConnectionPage } from "../src/features/connections/shared.ts";
import { expect, logIn, speakForDen, test, title } from "./app.ts";

const card = (page: Page, name: string) =>
  page.getByRole("region", { name, exact: true });
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const slow = { timeout: 20_000 };

test("General lists shared services without machine, backup or ntfy connections", async ({
  page,
}) => {
  await logIn(page, "/settings");
  const rows = card(page, "Shared services").getByRole("listitem");
  await expect(rows.filter({ hasText: "GitHub" })).toContainText(
    "The settings of your apps and machines",
  );
  await expect(
    page.locator(
      'main a[href*="/connections/machine/"], main a[href*="/connections/backups/"], main a[href$="/connections/ntfy"]',
    ),
  ).toHaveCount(0);
  await rows.getByRole("link", { name: "GitHub" }).click();
  await expect(title(page, "GitHub")).toBeFocused();
  await expect(card(page, "State")).toContainText("Works");
  await expect(card(page, "State")).toContainText("example/homelab");
  // Whatever other tests save is there too.
  await expect(
    card(page, "Latest events").getByRole("listitem").first(),
  ).toBeVisible();
  await page.getByRole("link", { name: "Settings" }).first().click();
  await expect(title(page, "Settings")).toBeVisible();
});

test("the address of the whole list leads to Settings", async ({ page }) => {
  await logIn(page, "/settings/connections");
  await expect(title(page, "Settings")).toBeVisible();
  await expect(card(page, "Shared services")).toBeVisible();
  await page.goto("/settings/connections/nothing/here");
  await expect(title(page, "Connection not found")).toBeVisible();
});

test("a connection is tested, and says what went wrong", async ({ page }) => {
  await logIn(page, "/settings/connections/ntfy");
  await button(page, "Test connection").click();
  await expect(page.getByText("ntfy answered")).toBeVisible();
  await page.getByRole("link", { name: "Change topics" }).click();
  await expect(card(page, "Topics")).toBeInViewport();
  await page.goto("/settings/connections/machine/workshop-server");
  await expect(card(page, "State")).toContainText("Not connected");
  await expect(card(page, "State")).toContainText("Restart the machine.");
  await button(page, "Test connection").click();
  await expect(
    page.getByText("Workshop server doesn't answer. Make sure"),
  ).toBeVisible();
  await page.getByRole("link", { name: "Machine overview" }).click();
  await expect(title(page, "Workshop server")).toBeVisible();
});

test("connection details don't say what breaks without them", async ({
  page,
}) => {
  for (const path of [
    "/settings/connections/ntfy",
    "/settings/connections/github",
    "/settings/connections/machine/home-server",
  ]) {
    await logIn(page, path);
    await expect(card(page, "Latest events")).toBeVisible();
    await expect(page.getByRole("heading", { name: /^Without / })).toHaveCount(
      0,
    );
  }
});

test("a token is replaced only by one that works", async ({
  page,
  isMobile,
}) => {
  await logIn(page, "/settings/connections/github");
  await button(page, "Replace token GITHUB_TOKEN").click();
  const dialog = page.getByRole("dialog", { name: "Replace GITHUB_TOKEN" });
  await expect(dialog).toContainText("then restarts with it");
  const field = dialog.getByLabel("New token");
  await expect(field).toHaveAttribute("type", "password");
  await field.fill("wrong_token_of_somebody");
  const replace = dialog.getByRole("button", { name: "Replace token" });
  // Both sizes share one den, and it tests one token at a time.
  await expect(async () => {
    await replace.click();
    await expect(dialog.getByRole("alert")).toContainText("doesn't accept", {
      timeout: 2000,
    });
  }).toPass(slow);
  if (isMobile) return;
  await field.fill("ghp_a_new_one_that_works");
  await expect(async () => {
    if (await dialog.isVisible()) await replace.click();
    await expect(dialog).toBeHidden({ timeout: 3000 });
  }).toPass(slow);
  await expect(card(page, "SnakeDen's settings")).toContainText("Saving");
  await expect(
    page.getByText("Changed the settings of SnakeDen").first(),
  ).toBeVisible(slow);
  await expect(card(page, "Latest events")).toContainText(
    'Saved "Change the settings of SnakeDen"',
  );
});

test("a page says since when nothing answers, and what to do after a while", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/settings/connections/github");
  const show = (more: Partial<Connection>) =>
    say("/api/events", "state", {
      // Another test may be replacing a token.
      operations: [],
      connections: [
        {
          ...{ id: "github", name: "GitHub", purpose: "Your settings" },
          ...{ state: "failed", problem: "GitHub doesn't answer." },
          advice: "Check the internet connection.",
          ...more,
        },
      ],
    });
  const ago = (minutes: number) =>
    new Date(Date.now() - minutes * 60_000).toISOString();
  const state = card(page, "State");
  await show({ answeredAt: ago(1.5) });
  await expect(state).toContainText("No answer for 1 min");
  await expect(state).not.toContainText("Check the internet");
  await show({ answeredAt: ago(150) });
  await expect(state).toContainText("No answer for 2 hr");
  await expect(state).toContainText("Check the internet connection.");
  // A token that is refused can be replaced right there.
  await show({
    advice: undefined,
    problem: "GitHub refuses the token. Save a new one as GITHUB_TOKEN.",
  });
  await state.getByRole("button", { name: "Replace token" }).click();
  await expect(
    page.getByRole("dialog", { name: "Replace GITHUB_TOKEN" }),
  ).toBeVisible();
});

test("both tokens are replaced together when both have ended", async ({
  page,
}) => {
  const sent: unknown[] = [];
  let mark: object = { isRefused: true };
  const say = await speakForDen(page);
  await logIn(page, "/settings");
  const answer = await page.request.get("/api/connections/one?id=github");
  const body = (await answer.json()) as ConnectionPage;
  await page.route("**/api/connections/one?*", (route) => {
    const tokens = body.tokens.map((token) => ({ ...token, ...mark }));
    return route.fulfill({ json: { ...body, tokens } });
  });
  await page.route("**/api/connections/replace-token", (route) => {
    sent.push(route.request().postDataJSON());
    return route.fulfill({
      ...{ status: 502, json: { problem: "Workshop server doesn't answer." } },
    });
  });
  await page.goto("/settings/connections/github");
  const tokens = card(page, "Tokens");
  await expect(tokens.getByText("Doesn't work anymore")).toHaveCount(2);
  // Another test may be saving the settings of the den, which hides the note
  // about tokens that aren't saved yet while that operation runs.
  await say("/api/events", "state", { operations: [] });
  await button(page, "Replace token GITHUB_TOKEN").click();
  const dialog = page.getByRole("dialog", { name: "Replace both tokens" });
  await dialog.getByLabel("New GITHUB_TOKEN").fill("ghp_the_first_new_one");
  await dialog
    .getByLabel("New GITHUB_MACHINES_TOKEN")
    .fill("ghp_the_second_new_one");
  mark = { isUnsaved: true };
  await dialog.getByRole("button", { name: "Replace tokens" }).click();
  await expect(dialog.getByRole("alert")).toContainText("doesn't answer");
  expect(sent).toEqual([
    {
      id: "github",
      tokens: [
        { name: "GITHUB_TOKEN", value: "ghp_the_first_new_one" },
        { name: "GITHUB_MACHINES_TOKEN", value: "ghp_the_second_new_one" },
      ],
    },
  ]);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  await expect(tokens).toContainText("Not saved yet");
  await tokens.getByRole("button", { name: "Try again" }).click();
  await expect(
    page.getByText("Workshop server doesn't answer.").first(),
  ).toBeVisible();
  expect(sent.at(-1)).toEqual({ id: "github", tokens: [] });
});

test("something wrong with a connection that works is in the list too", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/settings");
  await say("/api/events", "state", {
    operations: [],
    connections: [
      {
        ...{ id: "github", name: "GitHub", purpose: "Your settings" },
        ...{ state: "connected" },
        problem: "GitHub refuses GITHUB_MACHINES_TOKEN. Replace it.",
      },
    ],
  });
  const row = card(page, "Shared services").getByRole("link", {
    name: "GitHub",
  });
  await expect(card(page, "Shared services")).toContainText("Needs attention");
  await row.click();
  await expect(card(page, "State")).toContainText("Needs attention");
  await card(page, "State")
    .getByRole("button", { name: "Replace token" })
    .click();
  await expect(
    page.getByRole("dialog", { name: "Replace GITHUB_MACHINES_TOKEN" }),
  ).toBeVisible();
});

test("the page of a service also says what else is wrong there", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/settings/notifications");
  await say("/api/events", "state", {
    operations: [],
    connections: [
      {
        ...{ id: "ntfy", name: "ntfy", purpose: "Messages from your apps" },
        state: "connected",
      },
    ],
    alerts: [
      {
        ...{ id: "ntfy:backups", source: "ntfy", level: "warning" },
        title: "SnakeDen can't read the topic backups in ntfy",
        text: "Let the user of NTFY_TOKEN read this topic, or remove it in Settings.",
        since: new Date().toISOString(),
      },
    ],
  });
  const row = page.getByRole("group", { name: "ntfy connection" });
  await expect(
    card(page, "Topics").getByRole("link", { name: /ntfy connection/ }),
  ).toHaveCount(0);
  await expect(row.getByRole("switch")).toHaveCount(0);
  await expect(row).toContainText("Needs attention");
  await row.getByRole("link").click();
  await expect(card(page, "State")).toContainText(
    "can't read the topic backups",
  );
  await expect(card(page, "State")).toContainText("or remove it in Settings");
});

test("a token that ends soon counts as something to do", async ({ page }) => {
  const say = await speakForDen(page);
  await logIn(page, "/settings");
  const endsAt = new Date(Date.now() + 5 * 24 * 3_600_000).toISOString();
  await say("/api/events", "state", {
    operations: [],
    connections: [
      {
        ...{ id: "github", name: "GitHub", purpose: "Your settings" },
        ...{ state: "connected", tokens: [{ name: "GITHUB_TOKEN", endsAt }] },
      },
    ],
  });
  await expect(
    card(page, "Shared services").getByRole("listitem").filter({
      hasText: "GitHub",
    }),
  ).toContainText("Token ends soon");
});

test("online and offline machines both lead to their own diagnostics", async ({
  page,
}) => {
  for (const machine of ["home-server", "workshop-server"]) {
    await logIn(page, `/machines/${machine}`);
    await page
      .getByRole("link", { name: "Check connection", exact: true })
      .click();
    await expect(card(page, "State")).toBeVisible();
    if (await page.locator("aside").isVisible()) {
      await expect(
        page
          .getByRole("navigation", { name: "Main" })
          .getByRole("link", { name: "Machines", exact: true }),
      ).toHaveAttribute("aria-current", "page");
    }
    const back = page.getByRole("link", { name: "Machine overview" });
    await expect(back).toHaveAttribute("href", `/machines/${machine}`);
    await back.click();
    await expect(
      page.getByRole("link", { name: "Check connection", exact: true }),
    ).toBeVisible();
  }
});

test("a disconnected backup can be checked without opening its disabled menu", async ({
  page,
  isMobile,
}) => {
  if (isMobile) await page.setViewportSize({ width: 568, height: 320 });
  await logIn(page, "/storage/backups");
  const link = page
    .getByRole("link", { name: /Check connection to USB disk/ })
    .first();
  await link.click();
  await expect(title(page, "USB disk")).toBeVisible();
  if (await page.locator("aside").isVisible()) {
    await expect(
      page
        .getByRole("navigation", { name: "Main" })
        .getByRole("link", { name: "Storage", exact: true }),
    ).toHaveAttribute("aria-current", "page");
  }
  await button(page, "Test connection").click();
  await expect(
    page.getByRole("status").filter({ hasText: "Couldn't reach USB disk" }),
  ).toBeVisible();
  if (isMobile) {
    const warning = page
      .getByRole("status")
      .filter({ hasText: "Couldn't reach USB disk" });
    const box = await warning.boundingBox();
    const bar = await page
      .getByRole("navigation", { name: "Main" })
      .boundingBox();
    expect(box!.y + box!.height).toBeLessThanOrEqual(bar!.y);
  }
  await page
    .locator("header")
    .getByRole("link", { name: "Backups", exact: true })
    .click();
  await expect(link).toBeInViewport();
  await expect(link).toBeFocused();
  await page
    .getByRole("link", { name: /Check connection to Google Drive/ })
    .first()
    .click();
  await expect(title(page, "Google Drive")).toBeVisible();
  await expect(
    page.getByText(/isn't plugged in|Couldn't reach USB disk/),
  ).toHaveCount(0);
});

test("search finds a connection or a Settings tab directly", async ({
  page,
}) => {
  await logIn(page);
  for (const [term, result, region] of [
    ["Workshop connection", "Workshop server connection", "State"],
    ["passkey", "Access", "Login"],
    ["topics", "Notification settings", "Topics"],
  ] as const) {
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await page.getByPlaceholder("Search apps").fill(term);
    await page.getByRole("option", { name: result, exact: true }).click();
    await expect(card(page, region)).toBeVisible();
  }
});
