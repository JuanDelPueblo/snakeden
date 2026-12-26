import type { Page } from "@playwright/test";
import type { Dens } from "../src/core/types.ts";
import { expect, logIn, openTab, speakForDen, test, title } from "./app.ts";

const url = "http://home.localhost:4999";
const dens = {
  role: "main",
  home: {
    ...{ url, appId: "home-server/home-den", machineId: "home-server" },
    ...{ connected: true, isFound: true, machines: ["home-server"] },
  },
} satisfies Dens;
const card = (page: Page) => page.getByRole("region", { name: "Home den" });

/** Stands for the home den, and counts how often anything asks for it. */
async function homeDen(page: Page): Promise<string[]> {
  const asked: string[] = [];
  await page.route(`${url}/**`, async (route) => {
    asked.push(new URL(route.request().url()).pathname);
    await route.fulfill({
      contentType: "text/html",
      body: "<title>Home den</title><h1>The den at home</h1>",
    });
  });
  return asked;
}

test("without an answer, the app offers the same page of the home den", async ({
  page,
  context,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/machines");
  await expect(title(page, "Machines")).toBeVisible();
  await say("/api/events", "state", { dens });
  const asked = await homeDen(page);

  await context.setOffline(true);
  await expect(page.getByText("Not connected.")).toBeVisible();
  const offer = page.getByRole("link", { name: "Open home den" });
  // A slow moment is no reason to leave.
  await expect(offer).toBeHidden();
  await expect(offer).toBeVisible();
  expect(asked).toEqual([]);
  await offer.click();
  await expect(title(page, "The den at home")).toBeVisible();
  expect(new URL(page.url()).pathname).toBe("/machines");
});

test("the home den leaves some things to the main den, and leads back to it", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/settings");
  await expect(title(page, "Settings")).toBeVisible();
  const at = (answers: boolean): { dens: Dens } => ({
    dens: { role: "home", main: { url, answers } },
  });
  await say("/api/events", "state", at(false));
  await expect(
    page.getByText("You're in the home den. The main den doesn't answer."),
  ).toBeVisible();
  const back = page.getByRole("link", { name: "Open main den" });
  await expect(back).toBeHidden();
  await expect(
    page.getByRole("heading", { name: "Notifications" }),
  ).toHaveCount(0);
  await expect(page.getByText("Command line")).toBeHidden();

  await say("/api/events", "state", at(true));
  await expect(back).toHaveAttribute("href", `${url}/settings`);
  await page.goto("/machines");
  await expect(title(page, "Machines")).toBeVisible();
  await say("/api/events", "state", at(true));
  await expect(page.getByRole("link", { name: "Add machine" })).toBeHidden();
});

test("a home den is removed and added again", async ({ page, isMobile }) => {
  // The desktop and the phone run at the same time and share one den.
  test.skip(isMobile, "Only one of them can change it.");
  await logIn(page, "/machines/home-server/system");
  await expect(card(page)).toContainText("Connected to this den");
  const garage = card(page).getByRole("switch", { name: "Garage server" });
  await expect(garage).toBeChecked();
  await garage.click();
  await expect(garage).not.toBeChecked();
  await expect(
    card(page).getByRole("switch", { name: "Cloud server" }),
  ).not.toBeChecked();

  await card(page).getByRole("button", { name: "Remove home den" }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Remove home den" })
    .click();
  const add = card(page).getByRole("button", { name: "Add home den" });
  await expect(add).toBeVisible();
  await page.goto("/machines/cloud-server/system");
  await expect(title(page, "Cloud server")).toBeVisible();
  // The main den runs there.
  await expect(card(page)).toBeHidden();

  await page.goto("/machines/home-server/system");
  await add.click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Add home den" })
    .click();
  await expect(card(page)).toContainText("Saving its files in Git");
  await expect(card(page)).toContainText("Connected to this den");
});

test("a name that leads nowhere says what to enter where", async ({ page }) => {
  const say = await speakForDen(page);
  await logIn(page, "/machines/home-server/system");
  await expect(title(page, "Home server")).toBeVisible();
  await say("/api/events", "state", {
    dens: { ...dens, home: { ...dens.home, isFound: false } },
    // Another test may be adding it right now.
    operations: [],
  });
  await expect(card(page)).toContainText(
    "Nobody finds home.localhost:4999 yet",
  );
  await expect(card(page)).toContainText("Tailscale address of Home server");
});

test("a home den that never answered, or knows an old login, can be added again", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/machines/home-server/system");
  await expect(title(page, "Home server")).toBeVisible();
  const add = card(page).getByRole("button", { name: "Add home den" });
  const at = (addAgain: "unanswered" | "login-changed") => ({
    dens: { ...dens, home: { ...dens.home, connected: false, addAgain } },
    operations: [],
  });
  await say("/api/events", "state", at("unanswered"));
  await expect(card(page)).toContainText("The home den hasn't answered yet");
  await expect(add).toBeVisible();
  await say("/api/events", "state", at("login-changed"));
  await expect(card(page)).toContainText("The home den has to be added again");
  await openTab(page, "Overview");
  await page
    .getByRole("link", { name: "The home den has to be added again" })
    .click();
  await expect(card(page)).toBeFocused();
  await add.click();
  await expect(
    page.getByRole("alertdialog", { name: "Add a home den on Home server?" }),
  ).toBeVisible();
});

test("the home den isn't removed like any other app", async ({ page }) => {
  const say = await speakForDen(page);
  await logIn(page, "/apps/home-server/jellyfin");
  await expect(title(page, "Jellyfin")).toBeVisible();
  const remove = page.getByRole("button", { name: "Remove app" });
  await expect(remove).toBeVisible();
  await say("/api/events", "state", {
    dens: { ...dens, home: { ...dens.home, appId: "home-server/jellyfin" } },
  });
  await expect(remove).toBeHidden();
  await page.getByRole("link", { name: "the page of Home server" }).click();
  await expect(title(page, "Home server")).toBeVisible();
});
