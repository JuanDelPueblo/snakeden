import type { Page } from "@playwright/test";
import type { Connection } from "../src/core/types.ts";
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
    "New versions, and the settings of your apps",
  );
  await expect(rows.filter({ hasText: "Google Drive" })).toContainText("Works");

  await rows.getByRole("link", { name: "GitHub" }).click();
  await expect(title(page, "GitHub")).toBeFocused();
  await expect(card(page, "State")).toContainText("Works");
  await expect(card(page, "State")).toContainText("example/homelab");
  await expect(card(page, "Latest events")).toContainText("Found jellyfin");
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
  await replace.click();
  await expect(dialog.getByRole("alert")).toContainText("doesn't accept");
  // Both sizes share one den, and an app does one thing at a time.
  if (isMobile) return;
  await field.fill("ghp_a_new_one_that_works");
  await replace.click();
  await expect(dialog).toBeHidden(slow);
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
      connections: [
        {
          ...{ id: "github", name: "GitHub", purpose: "New versions" },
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

test("a token that ends soon counts as something to do", async ({ page }) => {
  const say = await speakForDen(page);
  await logIn(page, "/settings");
  const endsAt = new Date(Date.now() + 5 * 24 * 3_600_000).toISOString();
  await say("/api/events", "state", {
    connections: [
      {
        ...{ id: "github", name: "GitHub", purpose: "New versions" },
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
