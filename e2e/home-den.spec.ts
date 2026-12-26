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
const densCard = (page: Page) =>
  page.getByRole("region", { name: "Dens", exact: true });
const assigned: Dens = { ...dens, ownMachine: "cloud-server" };
const alone: Dens = { role: "main", ownMachine: "cloud-server" };
const homeRole: Dens = {
  role: "home",
  main: { url: "http://main.den.example", answers: true },
};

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

test("General lists both dens, marks this den and leads to the home den", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/settings");
  await expect(title(page, "Settings")).toBeVisible();
  await say("/api/events", "state", { dens: assigned, operations: [] });
  const region = densCard(page);
  await expect(region.getByText("Main den", { exact: true })).toBeVisible();
  await expect(region.getByText("Home den", { exact: true })).toBeVisible();
  await expect(region.getByText("This den", { exact: true })).toHaveCount(1);
  await expect(region).toContainText(new URL(page.url()).host);
  await expect(region).toContainText(new URL(dens.home.url).host);
  await expect(
    region.getByRole("listitem").filter({ hasText: "This den" }),
  ).toContainText("Main den");
  await expect(
    region.locator('a[href="/settings/connections/home-den"]'),
  ).toBeVisible();

  const manage = region.getByRole("link", { name: "Manage home den" });
  await expect(manage).toHaveAttribute(
    "href",
    "/machines/home-server/system#home-den",
  );
  await manage.focus();
  await page.keyboard.press("Enter");
  await expect(title(page, "Home server")).toBeVisible();
  await expect(page).toHaveURL(/\/machines\/home-server\/system#home-den$/);
  await say("/api/events", "state", { dens: assigned, operations: [] });
  await expect(
    card(page).getByRole("button", { name: "Remove home den" }),
  ).toBeVisible();
});

test("without a home den, General opens a dialog of machines that can have one", async ({
  page,
}) => {
  const say = await speakForDen(page);
  let added = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/home-den/add") added += 1;
  });
  await logIn(page, "/settings");
  await expect(title(page, "Settings")).toBeVisible();
  await say("/api/events", "state", { dens: alone, operations: [] });
  const region = densCard(page);
  await expect(region.getByText("Main den", { exact: true })).toBeVisible();
  await expect(region.getByText("Home den", { exact: true })).toHaveCount(0);
  await expect(region.getByText("This den", { exact: true })).toHaveCount(1);
  const add = region.getByRole("button", { name: "Add home den" });
  await add.focus();
  await page.keyboard.press("Enter");

  const dialog = page.getByRole("dialog", { name: "Add home den" });
  await expect(dialog).toBeVisible();
  const home = dialog.getByRole("link", { name: "Home server" });
  await expect(home).toHaveAttribute(
    "href",
    "/machines/home-server/system#home-den",
  );
  await expect(
    dialog.getByRole("link", { name: "Garage server" }),
  ).toHaveAttribute("href", "/machines/garage-server/system#home-den");
  await expect(
    dialog.getByRole("link", { name: "Workshop server" }),
  ).toHaveCount(0);
  // The machine with the main den can't have the home den.
  await expect(dialog.getByRole("link", { name: "Cloud server" })).toHaveCount(
    0,
  );
  expect(added).toBe(0);

  await home.focus();
  await page.keyboard.press("Enter");
  await expect(title(page, "Home server")).toBeVisible();
  await expect(page).toHaveURL(/\/machines\/home-server\/system#home-den$/);
  await say("/api/events", "state", { dens: alone, operations: [] });
  await expect(
    card(page).getByRole("button", { name: "Add home den" }),
  ).toBeVisible();
  await expect(card(page)).not.toContainText("Connected to this den");
  expect(added).toBe(0);
});

test("from the home den, General shows both roles and neither add nor manage", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/settings");
  await expect(title(page, "Settings")).toBeVisible();
  await say("/api/events", "state", { dens: homeRole, operations: [] });
  const region = densCard(page);
  await expect(region.getByText("Main den", { exact: true })).toBeVisible();
  await expect(region.getByText("Home den", { exact: true })).toBeVisible();
  await expect(region.getByText("This den", { exact: true })).toHaveCount(1);
  await expect(region).toContainText(new URL(page.url()).host);
  await expect(region).toContainText("main.den.example");
  await expect(
    region.getByRole("listitem").filter({ hasText: "This den" }),
  ).toContainText("Home den");
  await expect(
    region.locator('a[href="/settings/connections/main-den"]'),
  ).toBeVisible();
  await expect(
    region.getByRole("button", { name: "Add home den" }),
  ).toHaveCount(0);
  await expect(
    region.getByRole("link", { name: "Manage home den" }),
  ).toHaveCount(0);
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
