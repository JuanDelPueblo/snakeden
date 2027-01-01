import type { FrameLocator, Locator, Page } from "@playwright/test";
import { expect, test, touchAt } from "./app.ts";

/** What `docs/interface.md` promises about the demo. Each test has a den of its own, in its own page. */
type Place = Page | FrameLocator | Locator;
const slow = { timeout: 25_000 };
const title = (place: Place, name: string | RegExp) =>
  place.getByRole("heading", { level: 1, name, exact: true });
const button = (place: Place, name: string | RegExp) =>
  place.getByRole("button", { name, exact: true });
const region = (place: Place, name: string | RegExp) =>
  place.getByRole("region", { name, exact: true });
const answer = (place: Place, question: string | RegExp, name: string) =>
  place
    .getByRole("alertdialog", { name: question })
    .getByRole("button", { name, exact: true })
    .click();

const problems = new WeakMap<Page, string[]>();
test.beforeEach(({ page, baseURL }) => {
  const found: string[] = [];
  problems.set(page, found);
  page.on("pageerror", (error) => found.push(String(error)));
  page.on("console", (message) => {
    const isOfFrame = message.text().startsWith("An iframe which has both");
    if (message.type() === "error" || message.type() === "warning") {
      if (!isOfFrame) found.push(message.text());
    }
  });
  page.on("request", (request) => {
    const url = request.url();
    if (!url.startsWith(baseURL!) && !url.startsWith("data:")) found.push(url);
  });
});
test.afterEach(({ page }) => {
  expect(problems.get(page)).toEqual([]);
});

/** Opens the demo and one of its sections. */
async function open(page: Page, section?: string): Promise<Page> {
  await page.goto("/some/page/index.html");
  await expect(title(page, "Home")).toBeVisible();
  if (section) await goTo(page, section);
  return page;
}

async function goTo(place: Place, section: string) {
  const main = place.getByRole("navigation", { name: "Main" });
  const link = main.getByRole("link", { name: section });
  await expect(main).toBeVisible();
  if (await link.count()) await link.click();
  else {
    await main.getByRole("button", { name: "More" }).click();
    await place
      .getByRole("navigation", { name: "More" })
      .getByRole("link", { name: section })
      .click();
  }
  await expect(title(place, section)).toBeVisible();
}

async function openApp(place: Place, name: string) {
  await goTo(place, "Apps");
  await place.getByLabel("Filter apps").fill(name);
  await place.getByRole("link", { name, exact: true }).click();
  await expect(title(place, name)).toBeVisible();
}

const tryMore = async (place: Place, name: string) => {
  await button(place, "Try more").click();
  await place.getByRole("menuitem", { name }).click();
};

for (const frame of ["/framed", "/framed-same-origin"]) {
  test(`the demo works in a page at ${frame}`, async ({ page }) => {
    await page.goto(frame);
    const place = page.frameLocator("iframe");
    await expect(title(place, "Home")).toBeVisible();
    await openApp(place, "Grafana");
    await button(place, "Stop app").click();
    await answer(place, "Stop Grafana?", "Stop app");
    await expect(place.getByText("Grafana stopped in")).toBeVisible(slow);
    // Playwright's own waits for the page around it, which stays.
    await page.evaluate(() => history.back());
    await expect(title(place, "Apps")).toBeVisible();
    await expect(
      place.getByRole("listitem").filter({ hasText: "Grafana" }),
    ).toContainText("Stopped");
    // Without the right to send forms, a browser would do nothing here.
    await goTo(place, "Settings");
    await place.getByLabel("Name on Home").fill("Sam");
    await button(place, "Save name").click();
    await goTo(place, "Home");
    await expect(place.getByText("Welcome, Sam")).toBeVisible();
  });
}

test("an app stops, starts and restarts", async ({ page }) => {
  await open(page);
  await openApp(page, "Navidrome");
  await button(page, "Stop app").click();
  await answer(page, "Stop Navidrome?", "Stop app");
  await expect(page.getByText("Navidrome stopped in")).toBeVisible(slow);
  await button(page, "Start app").click();
  await expect(page.getByText("Navidrome started in")).toBeVisible(slow);
  await button(page, "Restart app").click();
  await answer(page, "Restart Navidrome?", "Restart app");
  await expect(page.getByText("Navidrome restarted in")).toBeVisible(slow);
});

test("a problem goes away with its cause", async ({ page }) => {
  await open(page);
  await page
    .getByRole("link", { name: /problems need attention in Activity/ })
    .click();
  await page.getByRole("link", { name: "Paperless-ngx isn't healthy" }).click();
  await button(page, "Stop app").click();
  await answer(page, "Stop Paperless-ngx?", "Stop app");
  await expect(page.getByText("Paperless-ngx stopped in")).toBeVisible(slow);
  await button(page, "Start app").click();
  await expect(page.getByText("Paperless-ngx started in")).toBeVisible(slow);
  await goTo(page, "Home");
  await expect(page.getByText("10 problems need attention")).toBeVisible();
  await expect(page.getByText("Paperless-ngx isn't healthy")).toBeHidden();
});

test("an update fails and goes back, works the second time and is undone", async ({
  page,
}) => {
  test.setTimeout(60_000);
  await open(page);
  await tryMore(page, "Let the next update fail");
  await openApp(page, "Jellyfin");
  await button(page, "Update app").click();
  await answer(page, "Update Jellyfin?", "Update app");
  await expect(page.getByText("Downloading the new version")).toBeVisible();
  await expect(page.getByText("Going back to the version before")) //
    .toBeVisible(slow);
  await expect(
    page.getByText(/^The new version of Jellyfin exited repeatedly/).first(),
  ) //
    .toBeVisible(slow);
  const result = page.getByRole("region", { name: "Update result" });
  await expect(result).toContainText(
    "Update failed. Jellyfin 10.11.4 is running again.",
  );
  await expect(result).toContainText("Restored from before the update.");
  await result.getByRole("button", { name: "Show details" }).click();
  await expect(
    page.getByText("Waiting until it's healthy, failed").first(),
  ).toBeVisible();
  await expect(
    page.getByText("Going back to the version before, done").first(),
  ).toBeVisible();

  // The result card belongs to the change we watched. The warning must also survive a return visit.
  await goTo(page, "Activity");
  await openApp(page, "Jellyfin");
  await expect(
    page.getByText("Version 10.11.5 failed last time", { exact: true }),
  ).toBeVisible();
  await button(page, "Update app").click();
  await expect(page.getByRole("alertdialog")).toContainText(
    "Version 10.11.5 failed last time.",
  );
  await answer(page, "Update Jellyfin?", "Update app");
  await expect(page.getByText("Jellyfin updated").first()).toBeVisible(slow);
  await expect(button(page, "Update app")).toBeHidden();
  await button(page, /^Go back to /)
    .first()
    .click();
  await answer(page, /^Take Jellyfin back/, "Go back");
  await expect(page.getByText("Went back to an earlier state").first()) //
    .toBeVisible(slow);
  // The two versions can have the same date and minute.
  for (const version of ["10.11.5", "10.11.4"]) {
    await page
      .getByRole("button", { name: `Go back to version ${version} from` })
      .first()
      .click();
    const question = page.getByRole("alertdialog", {
      name: `Take Jellyfin back to version ${version} from`,
    });
    await expect(question).toBeVisible();
    await question.getByRole("button", { name: "Cancel" }).click();
  }
});

test("an app gets another setting and is open to others", async ({ page }) => {
  test.setTimeout(60_000);
  await open(page);
  await openApp(page, "Homebox");
  await page.getByRole("link", { name: "Change settings" }).click();
  await page.getByRole("textbox", { name: "TZ" }).fill("Europe/Paris");
  const access = page.getByRole("combobox", { name: "Who can open it" });
  await access.selectOption("Only over Tailscale");
  const changes = region(page, "Changes");
  await changes.getByRole("button", { name: "Save changes" }).click();
  await expect(title(page, "Homebox")).toBeVisible(slow);
  await page.getByRole("link", { name: "Change settings" }).click();
  await expect(access).toHaveValue("tailscale");
  await expect(page.getByRole("textbox", { name: "TZ" })) //
    .toHaveValue("Europe/Paris");
});

test("apps are installed from the catalog and from a Compose file", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await open(page, "Apps");
  await page.getByRole("link", { name: "Install app" }).click();
  await page.getByRole("link", { name: "Mealie" }).click();
  await page.getByRole("textbox", { name: "Name", exact: true }).fill("Food");
  await button(page, "Review install").click();
  await button(page, "Install Food").click();
  await expect(page.getByText("Food installed")).toBeVisible(slow);

  await goTo(page, "Apps");
  await page.getByRole("link", { name: "Install app" }).click();
  await page.getByRole("link", { name: "Another app" }).click();
  await page.getByRole("textbox", { name: "Text of the Compose file" })
    .fill(`services:
  notes:
    image: ghcr.io/example/notes
    ports: ["8099:3000"]
    volumes: ["data:/data"]
volumes: { data: {} }
`);
  await button(page, "Read file").click();
  await button(page, "Review install").click();
  await button(page, "Install Notes").click();
  await expect(page.getByText("Notes installed")).toBeVisible(slow);
  await openApp(page, "Food");
  await openApp(page, "Notes");
  await goTo(page, "Activity");
  await page.getByRole("link", { name: "Changes", exact: true }).click();
  await expect(page.getByText("Notes installed")).toBeVisible();
});

test("backups run now, and one brings the data of an app back", async ({
  page,
}) => {
  test.setTimeout(60_000);
  await open(page, "Storage");
  await page.getByRole("link", { name: "Backups", exact: true }).click();
  const drive = region(page, "Google Drive of Home server");
  await drive.getByRole("button", { name: /^Back up/ }).click();
  await expect(drive.getByText(/^Backed up selected data to/)).toBeVisible(
    slow,
  );
  await expect(drive).toContainText("Backed up just now");

  await openApp(page, "Homebox");
  await page.getByRole("link", { name: "Restore data" }).click();
  await button(page, /^Restore/)
    .first()
    .click();
  await answer(page, "Restore Homebox", "Restore app");
  await expect(page.getByText("Homebox restored").first()).toBeVisible(slow);
});

test("choosing folders and VM disks for backup saves only confirmed changes", async ({
  page,
}) => {
  test.setTimeout(75_000);
  await open(page, "Storage");
  await page.getByRole("link", { name: "Backups", exact: true }).click();
  const choose = page.getByRole("link", {
    name: /Choose folders and VMs on Home server/,
  });
  await choose.click();
  const photos = page.getByRole("group", { name: "/mnt/tank/photos" });
  const drive = photos.getByRole("checkbox", { name: "Google Drive" });
  await expect(drive).not.toBeChecked();
  await drive.check();
  await page.getByRole("link", { name: "Back to backups" }).click();
  await answer(page, "Discard backup changes?", "Discard changes");
  await choose.click();
  await expect(drive).not.toBeChecked();
  const input = page.getByLabel("Folder on this machine");
  await input.fill("photos");
  await input.press("Enter");
  await expect(input).toHaveValue("photos");
  await expect(page.getByText(/Enter a full folder path/)).toBeVisible();
  await input.fill("/mnt/fast/projects");
  await expect(
    page.getByText("Add the folder or clear the path before saving."),
  ).toBeVisible();
  await input.press("Enter");
  await expect(button(page, "Save selection")).toBeDisabled();
  const folder = page.getByRole("group", { name: "/mnt/fast/projects" });
  const usb = folder.getByRole("checkbox", { name: "USB disk" });
  await expect(folder.getByRole("checkbox").first()).toBeFocused();
  await expect(
    page.getByText(
      "Choose a destination for /mnt/fast/projects or remove it before saving.",
    ),
  ).toBeVisible();
  await expect(usb).toHaveAccessibleName("USB disk (not plugged in)");
  await usb.check();
  const windows = page.getByRole("combobox", { name: "Windows 11" });
  await windows.selectOption("tank");
  await button(page, "Save selection").click();
  const question = page.getByRole("alertdialog", {
    name: "Save backup selection?",
  });
  await expect(question).toContainText("Copy /mnt/fast/projects to USB disk");
  await expect(question).toContainText("Copy Windows 11 to tank");
  await expect(question).toContainText("Plug in USB disk");
  await button(question, "Save selection").click();
  await expect(
    page
      .getByText("Changed the backup selection on Home server", {
        exact: false,
      })
      .first(),
  ).toBeVisible(slow);
  await expect(usb).toBeChecked();
  await button(page, "Show details").click();
  await expect(page.getByText("Changing the shares")).toHaveCount(0);
  await expect(
    page.getByText(/Waiting until Home server has it/),
  ).toBeVisible();
  await expect(windows).toHaveValue("tank");
  await expect(button(page, "Save selection")).toBeDisabled();
  await page.getByRole("link", { name: "Backups", exact: true }).click();
  await expect(title(page, "Backups")).toBeVisible();
  const entry = (name: string) =>
    page
      .getByRole("listitem")
      .filter({ has: page.getByRole("link", { name, exact: true }) });
  await expect(entry("/mnt/fast/projects")).toContainText("Plug in USB disk");
  await expect(entry("Windows 11")).toContainText("No backup run recorded");
  await choose.click();
  await expect(usb).toBeChecked();
  await expect(windows).toHaveValue("tank");
  await windows.selectOption("");
  await button(page, "Save selection").click();
  await expect(question).toContainText("Existing copies won't be deleted.");
  await expect(question).toContainText("restore them from Git history");
  await button(question, "Cancel").click();
  await expect(question).toHaveCount(0);
  await expect(windows).toHaveValue("");
  await windows.selectOption("tank");
  await expect(button(page, "Save selection")).toBeDisabled();
});

test("a VM restores an older copy to a new disk and can switch back from Backups", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await open(page, "VMs");
  await page
    .getByRole("link", { name: /Home Assistant/ })
    .first()
    .click();
  await page.getByRole("link", { name: "View disk copies" }).click();
  await expect(title(page, "Disk copies of Home Assistant")).toBeVisible();
  const copies = region(page, "Saved copies").getByRole("radio");
  await expect(copies).toHaveCount(2);
  await copies.last().check();
  const chosenDate = await copies
    .last()
    .locator("..")
    .locator(".font-medium")
    .innerText();
  expect(chosenDate).toMatch(/\d+:\d{2}:\d{2}/);
  const restore = button(region(page, "Saved copies"), "Restore to new disk");
  await restore.click();
  const question = page.getByRole("alertdialog", {
    name: "Restore Home Assistant to a new disk?",
  });
  await expect(question).toContainText("fast/vms/home-assistant-restored");
  await expect(question).toContainText(chosenDate);
  await expect(question).toContainText("tank/vms-restored/home-assistant");
  await button(question, "Cancel").click();
  await expect(question).toBeHidden();
  await expect(copies.last()).toBeChecked();
  await restore.click();
  await button(question, "Restore to new disk").click();
  const disk = region(page, "Current disk");
  await expect(disk).toContainText("fast/vms/home-assistant-restored", slow);
  await expect(disk).toContainText("tank/vms-restored/home-assistant");
  await expect(
    page.getByText(`Copy from ${chosenDate}`, { exact: true }),
  ).toBeVisible();
  await expect(region(page, "Previous disk")).toContainText(
    "fast/vms/home-assistant",
  );
  await expect(copies).toHaveCount(0);
  await page.getByRole("link", { name: "Home Assistant", exact: true }).click();
  await expect(title(page, "Home Assistant")).toBeVisible();
  await goTo(page, "Storage");
  await page.getByRole("link", { name: "Backups", exact: true }).click();
  const home = region(page, "Apps and data of Home server");
  await expect(home).toBeVisible();
  const all = button(home, /^Show all .* entries$/);
  if (await all.count()) await all.click();
  await home.getByRole("link", { name: /Home Assistant/ }).click();
  await button(page, "Switch back").click();
  await answer(
    page,
    "Switch Home Assistant back to the previous disk?",
    "Switch back",
  );
  await expect(copies).toHaveCount(2, slow);
  await expect(disk).toContainText("tank/vms/home-assistant");
  await expect(disk).not.toContainText("-restored");
  await expect(region(page, "Previous disk")).toHaveCount(0);
  await goTo(page, "Activity");
  await page.getByRole("link", { name: "Changes", exact: true }).click();
  await expect(
    page.getByText(`Copy from ${chosenDate}`, { exact: true }),
  ).toBeVisible();
});

test("a VM is made, stopped and started, and its console says what it is", async ({
  page,
}) => {
  test.setTimeout(90_000);
  await open(page, "VMs");
  await page.getByRole("link", { name: "Add VM" }).click();
  await page.getByLabel("System", { exact: true }).selectOption("Ubuntu 26.04");
  await page.getByLabel("Name", { exact: true }).fill("sandbox");
  await page.getByLabel("Your user name on it").fill("sam");
  await page
    .getByLabel("SSH key")
    .fill(`ssh-ed25519 ${"A".repeat(68)} sam@laptop`);
  await button(page, "Add VM").click();
  await expect(title(page, "VMs")).toBeVisible(slow);
  await page.getByRole("link", { name: "sandbox" }).click();
  await button(page, "Stop VM").click();
  await answer(page, "Stop sandbox?", "Stop VM");
  await expect(page.getByText("sandbox stopped in")).toBeVisible(slow);
  await button(page, "Start VM").click();
  await expect(page.getByText("sandbox started in")).toBeVisible(slow);
  await page.getByRole("link", { name: "Open console" }).click();
  await expect(page.getByRole("group", { name: "sandbox console" })) //
    .toContainText("sandbox is a made-up VM");
});

test("a folder is shared and changed", async ({ page }) => {
  test.setTimeout(60_000);
  await open(page, "Storage");
  await page.getByRole("link", { name: "Home server", exact: true }).click();
  const shares = region(page, "Shares on tank");
  await page.getByRole("link", { name: "Share a folder" }).click();
  await page.getByLabel("Name", { exact: true }).fill("Music");
  await page.getByLabel("Folder").fill("/mnt/tank/media/music");
  await page.getByRole("checkbox", { name: "sam" }).check();
  await button(page, "Share folder").click();
  const music = shares.getByRole("listitem").filter({ hasText: "Music" });
  await expect(music).toBeVisible(slow);
  await music.getByRole("link", { name: "Music" }).click();
  await page.getByLabel("Rights of sam").selectOption("Can only read");
  await button(page, "Save share").click();
  await expect(title(page, "Home server")).toBeVisible(slow);
  await expect(music).toContainText("read only");
});

test("an automation runs by hand", async ({ page }) => {
  await open(page, "Automations");
  const row = page.getByRole("listitem").filter({
    has: page.getByRole("heading", { name: "Copy the database" }),
  });
  await button(page, "Run now: Copy the database in Vaultwarden").click();
  await expect(row).toContainText("Finished just now", slow);
});

test("a machine installs its updates and restarts", async ({ page }) => {
  await open(page, "Machines");
  await page.getByRole("link", { name: "Cloud server" }).click();
  await page.getByRole("link", { name: /^System/ }).click();
  const updates = region(page, "Debian updates");
  await button(page, "Install updates").click();
  await answer(
    page,
    /^Install \d+ updates? on Cloud server/,
    "Install updates",
  );
  await expect(updates).toContainText("Debian is up to date", slow);
  await button(page, "Restart machine").click();
  await answer(page, "Restart Cloud server?", "Restart machine");
  await expect(page.getByText("Cloud server restarted in")).toBeVisible(slow);
});

test("a machine goes offline and comes back", async ({ page }) => {
  await open(page);
  await tryMore(page, "Take Garage server offline");
  await page
    .getByRole("link", { name: /problems need attention in Activity/ })
    .click();
  await page.getByRole("link", { name: /^Garage server is offline/ }).click();
  await expect(title(page, "Garage server")).toBeVisible();
  await tryMore(page, "Bring Garage server back");
  await expect(page.getByText("Offline", { exact: true })).toHaveCount(0);
  await openApp(page, "Frigate");
  await expect(button(page, "Restart app")).toBeEnabled(slow);
});

test("the demo opens dark and explains unavailable settings", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "light" });
  await open(page, "Settings");
  await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
  await expect(page.getByRole("group", { name: "Theme" })).toHaveCount(0);
  const settings = page.getByRole("navigation", { name: "Settings sections" });
  await settings.getByRole("link", { name: "Notifications" }).click();
  await button(page, "Turn on notifications").click();
  await expect(page.getByText("The demo can't send notifications.")) //
    .toBeVisible();
  await settings.getByRole("link", { name: "Access" }).click();
  await button(page, "Add passkey").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Password").fill("snakeden");
  await dialog.getByRole("button", { name: "Add passkey" }).click();
  await expect(dialog).toContainText("The demo can't keep passkeys.");
  await page.keyboard.press("Escape");

  await settings.getByRole("link", { name: "General" }).click();
  await button(page, "Log out").click();
  await expect(title(page, "Log in to SnakeDen")).toBeVisible();
  await expect(page.getByText("Demo password: snakeden")).toBeVisible();
  await page.getByLabel("Password", { exact: true }).fill("snakeden");
  await button(page, "Log in").click();
  await expect(title(page, "Settings")).toBeVisible();
  await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
});

test("starting over brings everything back", async ({ page }) => {
  await open(page);
  await openApp(page, "Homebox");
  await button(page, "Stop app").click();
  await answer(page, "Stop Homebox?", "Stop app");
  await expect(page.getByText("Homebox stopped in")).toBeVisible(slow);
  await tryMore(page, "Start over");
  await expect(title(page, "Home")).toBeVisible();
  await openApp(page, "Homebox");
  await expect(button(page, "Stop app")).toBeEnabled();
  await page.goBack();
  await expect(title(page, "Apps")).toBeVisible();
});

test("two pages with the demo leave each other alone", async ({
  page,
  context,
}) => {
  await open(page, "Settings");
  // The app keeps what it knows after five seconds.
  await page.waitForTimeout(6000);
  const other = await open(await context.newPage(), "Settings");
  await button(other, "Log out").click();
  await expect(title(other, "Log in to SnakeDen")).toBeVisible();
  await expect(title(page, "Settings")).toBeVisible();
});

test("the logs next to an app are below the line above it", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, "They cover the page on a phone.");
  await open(page);
  await openApp(page, "Grafana");
  await button(page, "Show logs").click();
  await button(page, "Close logs").click();
  await expect(button(page, "Close logs")).toBeHidden();
});

test("a link of the made-up homelab says why it opens nothing", async ({
  page,
}) => {
  await open(page);
  await page.getByRole("link", { name: /^Grafana \(opens/ }).click();
  await expect(page.getByText("grafana.example.com is made up.")).toBeVisible();
});

test("the line above the app covers nothing of it", async ({ page }) => {
  await open(page);
  const bar = page.getByRole("complementary", { name: "Demo" });
  const { height = 0 } = (await bar.boundingBox()) ?? {};
  await page.mouse.wheel(0, 600);
  await expect.poll(() => page.evaluate(() => scrollY)).toBeGreaterThan(300);
  // Without the line, the page would show above the app.
  expect((await bar.boundingBox())!.y).toBe(0);
  const top = await page.getByRole("banner").boundingBox();
  expect(top!.y).toBeGreaterThanOrEqual(height);
  const size = await page.evaluate(() => [
    document.documentElement.scrollWidth,
    innerWidth,
  ]);
  expect(size[0]).toBe(size[1]);
});

test("edit Home with the keyboard, cancel a rename and restore the original groups", async ({
  page,
}) => {
  await open(page);
  const edit = page.getByRole("link", { name: "Edit Home" });
  const popup = page.getByRole("dialog").filter({ has: page.locator("form") });
  const choose = async (name: string, option: string) =>
    popup
      .getByRole("combobox", { name, exact: true })
      .selectOption({ label: option });
  const submit = async (name: string) => {
    await button(popup, name).press("Enter");
    await expect(popup).toHaveCount(0);
  };
  await edit.press("Enter");
  await button(page, "Add section").press("Enter");
  const field = popup.getByRole("textbox", { name: "Section name" });
  await field.fill(" files ");
  await button(popup, "Add section").press("Enter");
  await expect(popup.getByRole("alert")).toContainText("Another section");
  await field.fill("Favorites");
  await choose("Position", "First");
  await submit("Add section");
  await expect(button(page, "Edit Favorites section")).toBeFocused();

  await button(page, "Move Router").press("Enter");
  await choose("Section", "Favorites");
  await submit("Move item");
  await expect(button(page, "Move Router")).toBeFocused();
  await button(page, "Move Nextcloud").press("Enter");
  await choose("Section", "Favorites");
  await choose("Position", "First");
  await submit("Move item");
  await button(page, "Save layout").press("Enter");
  const favorites = region(page, "Favorites");
  const names = favorites.getByRole("listitem");
  await expect(names).toContainText(["Nextcloud", "Router"]);
  await expect(page.getByRole("heading", { level: 2 }).first()).toHaveText(
    "Favorites",
  );
  await expect(region(page, "Files")).not.toContainText("Nextcloud");

  await edit.click();
  await button(page, "Edit Favorites section").click();
  await field.fill("Start");
  await choose("Position", "After Files");
  await submit("Apply changes");
  await expect(button(page, "Edit Start section")).toBeFocused();
  await button(page, "Cancel").click();
  await expect(names).toContainText(["Nextcloud", "Router"]);
  await edit.click();
  await button(page, "Reset layout").click();
  await answer(page, "Reset Home on all devices?", "Reset layout");
  await expect(title(page, "Home")).toBeVisible();
  await expect(favorites).toHaveCount(0);
  await expect(region(page, "Files")).toContainText("Nextcloud");
  await expect(region(page, "Network")).toContainText("Router");
});

test("Home links are added, edited, reset and removed without losing app links", async ({
  page,
}) => {
  await open(page);
  const edit = page.getByRole("link", { name: "Edit Home" });
  await expect(edit).toBeVisible();
  await edit.press("Enter");
  await expect(title(page, "Edit Home")).toBeVisible();

  const add = button(page, "Add link");
  await add.focus();
  await page.keyboard.press("Enter");
  const addDialog = page.getByRole("dialog", { name: "Add link" });
  await expect(addDialog).toBeVisible();
  await addDialog
    .getByRole("textbox", { name: "Name", exact: true })
    .fill("Coffee");
  await addDialog
    .getByRole("textbox", { name: "Address", exact: true })
    .fill("https://coffee.example.com");
  await addDialog
    .getByRole("combobox", { name: "Section", exact: true })
    .selectOption({ label: "Files" });
  await addDialog
    .getByRole("combobox", { name: "Position", exact: true })
    .selectOption({ label: "First" });
  await button(addDialog, "Add link").press("Enter");
  await expect(addDialog).toHaveCount(0);
  await expect(button(page, "Edit Coffee link")).toBeVisible();
  await button(page, "Save layout").click();
  await expect(title(page, "Home")).toBeVisible();

  const files = region(page, "Files");
  const nextcloud = files.getByRole("link", { name: /^Nextcloud\b/ });
  const router = region(page, "Network").getByRole("link", {
    name: /^Router\b/,
  });
  const coffee = files.getByRole("link", { name: /^Coffee\b/ });
  await expect(coffee).toBeVisible();
  await expect(coffee).toHaveAttribute("title", "Coffee");
  await expect(coffee).toHaveAttribute("href", "https://coffee.example.com");
  await expect(files.getByRole("listitem").first()).toContainText("Coffee");

  await edit.click();
  await expect(title(page, "Edit Home")).toBeVisible();
  await button(page, "Edit Coffee link").click();
  const editLink = page.getByRole("dialog", { name: "Edit link" });
  await expect(editLink).toBeVisible();
  const name = editLink.getByRole("textbox", { name: "Name", exact: true });
  const address = editLink.getByRole("textbox", {
    name: "Address",
    exact: true,
  });
  await expect(name).toHaveValue("Coffee");
  await expect(address).toHaveValue("https://coffee.example.com");
  await name.fill("Tea");
  await address.fill("https://tea.example.com");
  await button(editLink, "Apply changes").click();
  await expect(editLink).toHaveCount(0);
  await expect(button(page, "Edit Tea link")).toBeVisible();
  await button(page, "Save layout").click();
  await expect(title(page, "Home")).toBeVisible();

  const tea = files.getByRole("link", { name: /^Tea\b/ });
  await expect(tea).toBeVisible();
  await expect(tea).toHaveAttribute("title", "Tea");
  await expect(tea).toHaveAttribute("href", "https://tea.example.com");
  await expect(files.getByRole("listitem").first()).toContainText("Tea");
  await expect(page.getByRole("link", { name: /^Coffee\b/ })).toHaveCount(0);

  await edit.click();
  await button(page, "Reset layout").click();
  await answer(page, "Reset Home on all devices?", "Reset layout");
  await expect(title(page, "Home")).toBeVisible();
  const resetTea = region(page, "Links").getByRole("link", {
    name: /^Tea\b/,
  });
  await expect(resetTea).toBeVisible();
  await expect(resetTea).toHaveAttribute("title", "Tea");
  await expect(resetTea).toHaveAttribute("href", "https://tea.example.com");
  await expect(region(page, "Files")).not.toContainText("Tea");
  await expect(nextcloud).toHaveAttribute(
    "href",
    "https://nextcloud.example.com",
  );
  await expect(router).toHaveAttribute("href", "https://router.example.com");

  await edit.click();
  await button(page, "Edit Tea link").click();
  const editAgain = page.getByRole("dialog", { name: "Edit link" });
  await expect(editAgain).toBeVisible();
  await button(editAgain, "Remove link").click();
  const confirmation = page.getByRole("alertdialog");
  await expect(confirmation).toBeVisible();
  await button(confirmation, "Remove link").click();
  await expect(confirmation).toHaveCount(0);
  await expect(editAgain).toHaveCount(0);
  await expect(button(page, "Edit Tea link")).toHaveCount(0);
  await button(page, "Save layout").click();
  await expect(title(page, "Home")).toBeVisible();

  await expect(page.getByRole("link", { name: /^Tea\b/ })).toHaveCount(0);
  await expect(nextcloud).toBeVisible();
  await expect(router).toBeVisible();
});

test("drag apps and whole sections with a mouse or a finger", async ({
  page,
  isMobile,
}) => {
  await open(page);
  await page.getByRole("link", { name: "Edit Home" }).click();
  const drag = async (grip: Locator, destination: Locator) => {
    const point = async (item: Locator) => {
      const box = (await item.boundingBox())!;
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    };
    const from = await point(grip);
    const to = await point(destination);
    if (isMobile) {
      const finger = await touchAt(page, from);
      await finger.move(0, -13);
      await finger.move(to.x - from.x, to.y - from.y);
      await finger.up();
    } else {
      await page.mouse.move(from.x, from.y);
      await page.mouse.down();
      await page.mouse.move(to.x, to.y, { steps: 8 });
      await page.mouse.up();
    }
    await expect(page.getByRole("dialog")).toHaveCount(0);
  };
  const grip = (name: string) => button(page, name).locator("span").first();
  const files = button(page, "Edit Files section");
  await drag(grip("Move Nextcloud"), button(page, "Edit Development section"));
  const dev = region(page, "Edit Development section");
  await expect(dev.getByRole("listitem")).toContainText([
    "Nextcloud",
    "Forgejo",
  ]);
  await drag(grip("Move Forgejo"), button(dev, "Move Nextcloud"));
  await expect(dev.getByRole("listitem")).toContainText([
    "Forgejo",
    "Nextcloud",
  ]);
  await drag(
    grip("Edit Files section"),
    button(page, "Edit Development section"),
  );
  await expect(page.getByRole("heading", { level: 2 }).first()).toContainText(
    "Files",
  );
  await expect(files).toBeFocused();
  await button(page, "Save layout").click();
  await expect(title(page, "Home")).toBeVisible();
  await expect(page.getByRole("heading", { level: 2 }).first()).toHaveText(
    "Files",
  );
  await expect(region(page, "Development").getByRole("listitem")).toContainText(
    ["Forgejo", "Nextcloud"],
  );
});

test("clearing the Inbox leaves a read message and a dismissed message in Activity", async ({
  page,
}) => {
  await open(page);
  const inbox = page.getByRole("banner").getByRole("link", { name: /^Inbox/ });
  await expect(inbox).toHaveAccessibleName(/unread/);
  await inbox.click();
  const message = page.getByRole("button", {
    name: /^Unread: Couldn't restart Paperless-ngx/,
  });
  await message.click();
  await expect(message).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: /^Couldn't restart Paperless-ngx/ }),
  ).toHaveAttribute("aria-expanded", "true");
  await button(page, "Dismiss cameras").click();
  await expect(button(page, "Dismiss cameras")).toHaveCount(0);
  await button(page, "Clear all").click();
  await expect(page.getByText("Inbox is empty")).toBeVisible();
  await expect(inbox).toHaveAccessibleName("Inbox");
  await page
    .getByRole("link", { name: "Notification history in Activity" })
    .click();
  await expect(title(page, "Activity")).toBeVisible();
  await expect(
    page.getByRole("button", { name: /^Couldn't restart Paperless-ngx/ }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: /^cameras/ }).first(),
  ).toBeVisible();
  await inbox.click();
  await expect(page.getByText("Inbox is empty")).toBeVisible();
});

test("Home editing fits between both phone bars in short landscape", async ({
  page,
}) => {
  await page.setViewportSize({ width: 568, height: 320 });
  await open(page);
  await page.getByRole("link", { name: "Edit Home" }).click();
  await expect(title(page, "Edit Home")).toBeFocused();
  const tile = button(page, "Move Duplicati");
  for (let i = 0; i < 10; i++) {
    await page.keyboard.press("Tab");
    if (await tile.evaluate((element) => document.activeElement === element))
      break;
  }
  await expect(tile).toBeFocused();
  const visible = async (button: Locator) => {
    await expect
      .poll(() =>
        button.evaluate((el) => {
          const box = el.getBoundingClientRect();
          const x = box.left + box.width / 2;
          return [box.top + 2, box.bottom - 2].every((y) =>
            el.contains(document.elementFromPoint(x, y)),
          );
        }),
      )
      .toBe(true);
  };
  await visible(tile);
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Move Duplicati" });
  await visible(button(dialog, "Move item"));
  await visible(button(dialog, "Cancel"));
  await page.keyboard.press("Escape");
  await expect(tile).toBeFocused();
});
