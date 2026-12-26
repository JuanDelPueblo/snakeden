import type { Page } from "@playwright/test";
import { expect, logIn, test, title } from "./app.ts";

const card = (page: Page, name: string) =>
  page.getByRole("region", { name, exact: true });
const access = (page: Page) =>
  page.getByRole("combobox", { name: "Who can open it" });
const slow = { timeout: 20_000 };

test("who can open an app is one choice, and everyone needs a second look", async ({
  page,
  isMobile,
}) => {
  test.setTimeout(60_000);
  // The desktop and the phone run at the same time and share one den.
  const [name, path] = isMobile
    ? ["Homebox", "/apps/home-server/homebox/settings"]
    : ["Grafana", "/apps/home-server/grafana/settings"];
  const id = name.toLowerCase();
  await logIn(page, path);
  await expect(access(page)).toHaveValue("login");
  await expect(access(page)).toHaveAccessibleDescription(
    "Authelia asks for a login first.",
  );
  await expect(access(page).locator("option")).toHaveText([
    ...["Everyone", "After a login", "Only over Tailscale"],
  ]);
  const changes = card(page, "Changes");

  // Going there and back changes nothing.
  await access(page).selectOption("Everyone");
  await expect(changes).toContainText("middlewares: [authelia]");
  await access(page).selectOption("After a login");
  await expect(changes).toContainText("No changes yet");

  await access(page).selectOption("Everyone");
  await changes.getByRole("button", { name: "Save changes" }).click();
  const question = page.getByRole("alertdialog", {
    name: `Open ${name} to everyone?`,
  });
  await expect(question).toContainText("keeps strangers out");
  await question.getByRole("button", { name: "Cancel" }).click();
  await expect(question).toBeHidden();

  await access(page).selectOption("Only over Tailscale");
  await expect(changes).toContainText(`${id}-tailscale`);
  await changes.getByRole("button", { name: "Save changes" }).click();
  await expect(title(page, name)).toBeVisible(slow);
  await page.goto(path);
  await expect(access(page)).toHaveValue("tailscale", slow);
});

test("what the file does by hand stays that way", async ({ page }) => {
  await logIn(page, "/apps/home-server/immich/settings");
  // Its app on phones can't log in there.
  await access(page).selectOption("After a login");
  await expect(
    page.getByText("The Immich app on phones can't get past another login"),
  ).toBeVisible();
  await page.getByRole("button", { name: /^traefik.yaml/ }).click();
  const text = page.getByLabel("Text of traefik.yaml");
  await text.fill(
    (await text.inputValue()).replace("authelia", "something-else"),
  );
  await expect(card(page, "Access")).toContainText("Set by hand");
  await expect(access(page)).toBeHidden();
});

test("SnakeDen's own login and the login app have nothing in front of them", async ({
  page,
}) => {
  await logIn(page, "/apps/home-server/authelia/settings");
  await expect(card(page, "Changes")).toBeVisible();
  await expect(access(page)).toBeHidden();
});

test("whoever removes the login learns which apps nobody can open then", async ({
  page,
}) => {
  await logIn(page, "/apps/home-server/authelia");
  await page.getByRole("button", { name: "Remove app" }).click();
  const question = page.getByRole("alertdialog", { name: "Remove Authelia?" });
  await expect(question).toContainText(
    /Nobody can open .*Syncthing.* without it/,
  );
  await question.getByRole("button", { name: "Cancel" }).click();

  await page.goto("/apps/home-server/navidrome");
  await page.getByRole("button", { name: "Remove app" }).click();
  const other = page.getByRole("alertdialog", { name: "Remove Navidrome?" });
  await expect(other).toContainText("Keep its data");
  await expect(other).not.toContainText("Nobody can open");
});

test("a new app asks for a login unless something would stop working", async ({
  page,
}) => {
  await logIn(page, "/install/mealie");
  await expect(access(page)).toHaveValue("login");
  await page
    .getByRole("textbox", { name: "Address", exact: true })
    .fill("recipes.example.org");
  await expect(access(page)).toHaveValue("");
  await access(page).selectOption("After a login");
  await page.getByRole("button", { name: "Review install" }).click();
  await expect(
    page.getByText("addresses that end with example.com"),
  ).toBeVisible();
  await expect(access(page)).toBeFocused();
  await access(page).selectOption("Only over Tailscale");
  await page.getByRole("button", { name: "Review install" }).click();
  await expect(
    page.getByRole("group", { name: "Review install" }),
  ).toContainText("Only over Tailscale");

  // "Everyone" can be the whole internet, so it's never there without a choice.
  await page.goto("/install/vaultwarden");
  await expect(access(page)).toHaveValue("");
  await expect(access(page)).toHaveAccessibleDescription(
    /^With "Everyone", anyone who .* that is the whole internet\./,
  );
  await page.getByRole("button", { name: "Review install" }).click();
  await expect(page.getByText("Choose who can open it.")).toBeVisible();
  await expect(access(page)).toBeFocused();
  await access(page).selectOption("Everyone");
  await expect(page.getByText("Choose who can open it.")).toBeHidden();
  await page.goto("/install/authelia");
  await expect(
    page.getByRole("textbox", { name: "Your email address" }),
  ).toBeVisible();
  await expect(access(page)).toBeHidden();
});

test("the machine shows its DNS server, and blocking can be paused", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, "It would meet the one on the desktop.");
  await logIn(page, "/machines/home-server/system");
  const dns = card(page, "DNS at home");
  await expect(dns).toContainText("Works");
  await expect(dns).toContainText("Pi-hole knows 14 of 14 addresses");
  await dns
    .getByRole("button", { name: "Pause blocking for 5 minutes" })
    .click();
  await expect(dns).toContainText("Blocking is paused, ends in");
  await dns.getByRole("button", { name: "Block again" }).click();
  await expect(dns).toContainText("Works");
  await expect(dns.getByRole("button")).toHaveText(
    "Pause blocking for 5 minutes",
  );
});
