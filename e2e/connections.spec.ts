import type { Page } from "@playwright/test";
import type { Connection } from "../src/core/types.ts";
import type { ConnectionPage } from "../src/features/connections/shared.ts";
import { expect, logIn, speakForDen, test, title } from "./app.ts";

const card = (page: Page, name: string) =>
  page.getByRole("region", { name, exact: true });
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const slow = { timeout: 20_000 };

test("the list has everything once, and what needs a hand first", async ({
  page,
}) => {
  await logIn(page, "/settings");
  const rows = card(page, "Connections").getByRole("listitem");
  await expect(rows.first()).toContainText("Workshop server");
  await expect(rows.first()).toContainText("Not connected");
  await expect(rows.nth(1)).toContainText("USB disk");
  await expect(rows.filter({ hasText: "GitHub" })).toContainText(
    "The settings of your apps and machines",
  );
  // Other tests send backups of more machines there.
  await expect(
    rows.filter({ hasText: /Google Drive.*from Home server/ }),
  ).toContainText("Works");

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
  await expect(card(page, "Connections")).toBeVisible();
  await page.goto("/settings/connections/nothing/here");
  await expect(title(page, "Connection not found")).toBeVisible();
});

test("a connection is tested, and says what went wrong", async ({ page }) => {
  await logIn(page, "/settings/connections/ntfy");
  await button(page, "Test connection").click();
  await expect(page.getByText("ntfy answered")).toBeVisible();
  await page.getByRole("link", { name: "Change topics" }).click();
  await expect(card(page, "Messages from ntfy")).toBeInViewport();
  await page.goto("/settings/connections/machine/workshop-server");
  await expect(card(page, "State")).toContainText("Not connected");
  await expect(card(page, "State")).toContainText("Restart the machine.");
  await button(page, "Test connection").click();
  await expect(
    page.getByText("Workshop server doesn't answer. Make sure"),
  ).toBeVisible();
  await page.getByRole("link", { name: "Show machine" }).click();
  await expect(title(page, "Workshop server")).toBeVisible();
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
  const row = card(page, "Connections").getByRole("link", { name: "GitHub" });
  await expect(card(page, "Connections")).toContainText("Needs attention");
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
  await logIn(page, "/settings");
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
  const row = card(page, "Connections").getByRole("listitem").filter({
    hasText: "ntfy",
  });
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
    card(page, "Connections").getByRole("listitem").filter({
      hasText: "GitHub",
    }),
  ).toContainText("Token ends soon");
});
