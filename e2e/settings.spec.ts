import type { Page } from "@playwright/test";
import type { App, Connection } from "../src/core/types.ts";
import { expect, logIn, speakForDen, test, title } from "./app.ts";

const field = (page: Page, name: string) =>
  page.getByRole("textbox", { name, exact: true });
const changes = (page: Page) =>
  page.getByRole("region", { name: "Changes", exact: true });
const save = (page: Page) =>
  changes(page).getByRole("button", { name: "Save changes" });

test("new settings are shown, saved and used, from the page of the app and back", async ({
  page,
  isMobile,
}) => {
  // The desktop and the phone run at the same time and share one den.
  const [name, path] = isMobile
    ? ["Caddy", "/apps/cloud-server/caddy"]
    : ["Syncthing", "/apps/home-server/syncthing"];
  await logIn(page, path);
  await page.getByRole("link", { name: "Change settings" }).click();
  await expect(title(page, `${name} settings`)).toBeVisible();
  await expect(changes(page)).toContainText("No changes yet");
  await expect(save(page)).toBeHidden();

  await field(page, "TZ").fill("Europe/Paris");
  await page.getByRole("button", { name: "Add setting" }).click();
  await expect(field(page, "Name")).toBeFocused();
  await field(page, "Name").fill("LOG_LEVEL");
  await field(page, "Value").fill("yes");
  const review = page.getByRole("button", { name: "Review changes" });
  await review.click();
  await expect(review).toBeHidden();
  await expect(changes(page).getByText("After", { exact: true })) //
    .toBeVisible({ visible: !isMobile });
  // One of the two ways to show it is hidden.
  const shown = changes(page).getByText('LOG_LEVEL: "yes"');
  await expect(shown.filter({ visible: true })).toHaveCount(1);
  await expect(changes(page)).toContainText(`Saving restarts ${name}.`);

  await save(page).click();
  await expect(changes(page)).toContainText("Saving the new settings");
  await expect(field(page, "TZ")).toBeDisabled();
  await expect(title(page, name)).toBeVisible({ timeout: 15_000 });
  await expect(
    page.getByText(`Changed the settings of ${name}`).first(),
  ).toBeVisible();
  await expect(
    page
      .getByRole("region", { name: "Recent changes" })
      .getByText("Changed the settings"),
  ).toBeVisible();
  // Back doesn't lead to the form again.
  await page.goBack().catch(() => {});
  await expect(page).not.toHaveURL(/settings$/);
});

test("settings that Git has and the app doesn't use say so, and need no second save", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, "It would meet the one on the desktop.");
  test.setTimeout(60_000);
  let saves = 0;
  page.on("request", (request) => {
    const isSave = request.url().endsWith("/api/apps/settings");
    if (isSave && request.method() === "POST") saves += 1;
  });
  await logIn(page, "/apps/cloud-server/uptime-kuma/settings");
  await field(page, "TZ").fill("Etc/UTC");
  // Reading the files again takes a while, and the page can't know yet that Git has them all.
  await page.route("**/api/apps/settings?*", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.continue();
  });
  await save(page).click();
  await expect(changes(page).getByRole("alert")).toContainText(
    "Git has the new settings, but Uptime Kuma isn't using them yet.",
    { timeout: 15_000 },
  );
  // Git has them, so there is nothing left to save or to lose.
  await expect(save(page)).toBeDisabled();
  await page.getByRole("link", { name: "Uptime Kuma" }).click();
  await expect(title(page, "Uptime Kuma")).toBeVisible();
  await page.getByRole("link", { name: "Change settings" }).click();
  await expect(field(page, "TZ")).toHaveValue("Etc/UTC");
  await expect(save(page)).toBeHidden();
  const note = page.getByText("Uptime Kuma isn't using its new settings yet");
  await expect(note).toBeVisible();
  await page.reload();
  await expect(field(page, "TZ")).toHaveValue("Etc/UTC");

  await page.getByRole("link", { name: "Uptime Kuma" }).click();
  const label = page.getByText("New settings not in use");
  await expect(label).toBeVisible();
  await expect(note).toBeVisible();
  await page.getByRole("button", { name: "Use new settings" }).click();
  await page
    .getByRole("alertdialog", {
      name: "Restart Uptime Kuma with its new settings?",
    })
    .getByRole("button", { name: "Restart app" })
    .click();
  await expect(page.getByText(/^Changed the settings of Uptime Kuma in/)) //
    .toBeVisible({ timeout: 15_000 });
  await expect(note).toBeHidden();
  await expect(label).toBeHidden();
  expect(saves).toBe(1);
});

test("a file that somebody else has changed keeps both changes", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, "It would meet the one on the desktop.");
  await logIn(page, "/apps/cloud-server/forgejo/settings");
  await field(page, "TZ").fill("Etc/UTC");
  await save(page).click();
  await expect(
    page.getByText("compose.yaml has changed in Git since you opened it"),
  ).toBeVisible({ timeout: 15_000 });
  await expect(field(page, "TZ")).toHaveValue("Etc/UTC");
  await expect(save(page)).toBeDisabled();
  const refusal = changes(page).getByRole("alert");
  await expect(refusal).toBeVisible();
  await page.getByRole("button", { name: "Keep my changes" }).click();
  // What it says is taken care of.
  await expect(refusal).toBeHidden();
  await expect(field(page, "TZ")).toHaveValue("Etc/UTC");
  // The comparison is with the new file, and takes nothing back.
  await expect(changes(page)).not.toContainText("# Looked at");
  await save(page).click();
  await expect(title(page, "Forgejo")).toBeVisible({ timeout: 15_000 });
});

test("the form says it too when keeping a change takes back what somebody else did", async ({
  page,
}) => {
  await logIn(page, "/apps/home-server/jellyfin/settings");
  await field(page, "TZ").fill("Etc/UTC");
  await page.route("**/api/apps/settings", (route) =>
    route.fulfill({ status: 409, json: { problem: "Not now." } }),
  );
  await page.route("**/api/apps/settings?*", async (route) => {
    const answer = await route.fetch();
    const { files } = await answer.json();
    files[0].version = "newer";
    files[0].text = files[0].text.replace("10.11.4", "10.11.9");
    await route.fulfill({ json: { files } });
  });
  // Somebody who only looks at the whole file still keeps both changes.
  await page.getByRole("button", { name: "Show whole file" }).click();
  await page.getByRole("button", { name: "Show form" }).click();
  await save(page).click();
  const keep = page.getByRole("button", { name: "Keep my changes" });
  const warning = page.getByText("Keeping your changes undoes the ones in Git");
  await expect(keep).toBeVisible();
  await expect(warning).toBeHidden();

  await page.getByRole("button", { name: "Show whole file" }).click();
  await expect(warning).toBeVisible();
  const text = field(page, "Text of compose.yaml");
  await text.fill((await text.inputValue()).replace("# Films", "# All films"));
  await page.getByRole("button", { name: "Show form" }).click();
  await expect(field(page, "TZ")).toHaveValue("Etc/UTC");
  await expect(warning).toBeVisible();
});

test("a version that Git has already is named before new settings install it too", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/apps/home-server/jellyfin/settings");
  const app: App = {
    id: "home-server/jellyfin",
    machineId: "home-server",
    name: "Jellyfin",
    state: "running",
    services: [],
    links: [],
    updateAvailable: true,
    updates: [
      {
        id: "example/homelab#7",
        commit: "abc",
        url: "https://github.com/example/homelab/pull/7",
        changes: [{ service: "jellyfin", from: "10.11.4", to: "11.0.0" }],
        major: true,
        hasNotes: false,
        accepted: true,
      },
    ],
    settingsInGit: {},
    actions: ["restart", "update"],
  };
  await say("/api/events", "state", { apps: [app] });
  await field(page, "TZ").fill("Etc/UTC");
  await expect(changes(page)).toContainText(
    "Saving also installs the new version",
  );
  await expect(changes(page)).toContainText("11.0.0");
  await expect(changes(page)).toContainText("Major version");
});

test("nothing leaves the page without a question", async ({ page }) => {
  await logIn(page, "/apps/home-server/immich");
  await page.getByRole("link", { name: "Change settings" }).click();
  // Nothing was typed, so nobody has to be asked.
  await page.goBack();
  await expect(title(page, "Immich")).toBeVisible();
  await page.getByRole("link", { name: "Change settings" }).click();
  const zone = field(page, "TZ").first();
  await zone.fill("Etc/UTC");

  const question = page.getByRole("alertdialog", {
    name: "Discard your changes?",
  });
  const stay = async () => {
    await question.getByRole("button", { name: "Cancel" }).click();
    await expect(question).toBeHidden();
    await expect(zone).toHaveValue("Etc/UTC");
  };
  await page.goBack();
  await expect(question).toBeVisible();
  await stay();
  await page.goBack();
  await stay();
  await page.getByRole("link", { name: "Home", exact: true }).click();
  await stay();
  await page.getByRole("link", { name: "Immich", exact: true }).click();
  await question.getByRole("button", { name: "Discard changes" }).click();
  await expect(title(page, "Immich")).toBeVisible();
  await expect(question).toBeHidden();

  // What was taken back is no change, and one step back is enough again.
  await page.getByRole("link", { name: "Change settings" }).click();
  await zone.fill("Etc/UTC");
  await zone.fill("Europe/Zurich");
  await expect(changes(page)).toContainText("No changes yet");
  await page.goBack();
  await expect(title(page, "Immich")).toBeVisible();
});

test("an open form survives whatever the den says or doesn't say", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/apps/home-server/immich/settings");
  const zone = field(page, "TZ").first();
  await zone.fill("Etc/UTC");
  const down: Connection = {
    id: "sample-apps",
    name: "Apps",
    state: "failed",
    answeredAt: "2026-01-01T00:00:00Z",
    problem: "SnakeDen's program doesn't answer. Check that it's running.",
  };
  await say("/api/events", "state", { connections: [down] });
  await expect(changes(page)).toContainText(
    "You can save once the apps load again.",
  );
  await expect(save(page)).toBeDisabled();
  await say("/api/events", "state", { connections: [], apps: [] });
  await expect(zone).toHaveValue("Etc/UTC");
  await page.route("**/api/apps/settings", (route) => route.abort());
  await expect(save(page)).toBeEnabled();
  await save(page).click();
  await expect(changes(page).getByRole("alert")).toContainText(
    "Couldn't reach the server.",
  );
  await say("/api/events", "error");
  await expect(zone).toHaveValue("Etc/UTC");
});

test("a mistake in the text leads to its line and can't be saved", async ({
  page,
}) => {
  await logIn(page, "/apps/home-server/jellyfin/settings");
  await page.getByRole("button", { name: "Show whole file" }).click();
  const text = field(page, "Text of compose.yaml");
  const before = await text.inputValue();
  await text.fill(before.replace("environment:", "enviroment:"));
  await expect(changes(page)).toContainText("Line 7");
  await expect(changes(page)).toContainText(`"enviroment" isn't allowed here.`);
  await expect(save(page)).toBeDisabled();
  await changes(page).getByRole("button", { name: "Go to line" }).click();
  await expect(text).toBeFocused();
  const selected = await text.evaluate((element: HTMLTextAreaElement) =>
    element.value.slice(element.selectionStart, element.selectionEnd),
  );
  expect(selected.trim()).toBe("enviroment:");
  await expect(text).toBeInViewport();

  await text.fill("services: {");
  await page.getByRole("button", { name: "Show form" }).click();
  await expect(page.getByText("can't be shown as a form")).toBeVisible();
  await text.fill(before.replace("Europe/Zurich", "Etc/UTC"));
  await page.getByRole("button", { name: "Show form" }).click();
  await expect(field(page, "TZ")).toHaveValue("Etc/UTC");
});

test("a secret is stored outside Git, or saved only after a question", async ({
  page,
}) => {
  const bodies: { files: { text: string }[] }[] = [];
  await page.route("**/api/apps/settings", (route) => {
    bodies.push(route.request().postDataJSON());
    return route.fulfill({ status: 502, json: { problem: "Not now." } });
  });
  await logIn(page, "/apps/home-server/jellyfin/settings");
  await expect(page.getByText("Stored outside Git")).toBeVisible();
  await expect(field(page, "OPENSUBTITLES_PASSWORD")).toHaveCount(0);

  await page.getByRole("button", { name: "Add setting" }).click();
  await field(page, "Name").fill("API_TOKEN");
  await field(page, "Value").fill("hunter$2");
  await expect(changes(page)).toContainText(
    "Anyone with access to Git could read API_TOKEN.",
  );
  await save(page).click();
  const question = page.getByRole("alertdialog", { name: /^Save API_TOKEN/ });
  await question.getByRole("button", { name: "Cancel" }).click();
  await expect(question).toBeHidden();
  expect(bodies).toEqual([]);

  await save(page).click();
  await question.getByRole("button", { name: "Save changes" }).click();
  await expect(question.getByRole("alert")).toContainText("Not now.");
  const [body] = bodies;
  expect(body!.files).toHaveLength(1);
  expect(body!.files[0]!.text).toContain(
    "      OPENSUBTITLES_PASSWORD: ${OPENSUBTITLES_PASSWORD}\n      API_TOKEN: hunter$$2\n",
  );
});

test("a secret typed right before saving is asked about too", async ({
  page,
}) => {
  let saves = 0;
  await page.route("**/api/apps/settings", (route) => {
    saves += 1;
    return route.fulfill({ status: 502, json: { problem: "Not now." } });
  });
  await logIn(page, "/apps/home-server/jellyfin/settings");
  await field(page, "TZ").fill("Etc/UTC");
  await page.getByRole("button", { name: "Add setting" }).click();
  await field(page, "Name").fill("API_TOKEN");
  await expect(save(page)).toBeEnabled();
  // On a slow phone, the comparison is still the old one when the button gets pressed.
  await field(page, "Value").evaluate((input: HTMLInputElement) => {
    const { set } = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    )!;
    set!.call(input, "hunter2");
    input.dispatchEvent(new Event("input", { bubbles: true }));
    [...document.querySelectorAll("button")]
      .find(({ textContent }) => textContent === "Save changes")!
      .click();
  });
  await expect(
    page.getByRole("alertdialog", { name: "Save API_TOKEN to Git?" }),
  ).toBeVisible();
  expect(saves).toBe(0);
});

test("saving is followed to its end even if the answer gets lost", async ({
  page,
  isMobile,
}) => {
  const name = isMobile ? "Navidrome" : "Audiobookshelf";
  const path = `/apps/home-server/${name.toLowerCase()}`;
  await logIn(page, path);
  await page.getByRole("link", { name: "Change settings" }).click();
  await field(page, "TZ").fill("Etc/UTC");
  await page.route("**/api/apps/settings", async (route) => {
    await route.fetch();
    await route.abort();
  });
  await save(page).click();
  await expect(changes(page)).toContainText("Saving the new settings");
  await expect(title(page, name)).toBeVisible({ timeout: 15_000 });
});

test("the keyboard keeps its place when a button goes away", async ({
  page,
}) => {
  await logIn(page, "/apps/home-server/jellyfin/settings");
  const remove = (name: string) =>
    page.getByRole("button", { name: `Remove ${name}`, exact: true });
  await remove("8096").press("Enter");
  await expect(remove("7359")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button", { name: "Add port" })).toBeFocused();
});

test("the note about what to fix first goes away with the problem", async ({
  page,
}) => {
  await logIn(page, "/apps/home-server/jellyfin/settings");
  await page.getByRole("button", { name: "Add setting" }).click();
  await field(page, "Name").fill("TZ");
  await page.getByRole("button", { name: "Show whole file" }).click();
  const note = page.getByText("Fix the settings below to see the whole file.");
  await expect(note).toBeVisible();
  await field(page, "Name").fill("LANG");
  await expect(note).toBeHidden();
  await page.getByRole("button", { name: "Show whole file" }).click();
  await expect(field(page, "Text of compose.yaml")).toHaveValue(/LANG:/);
});

test("only apps whose files can be changed offer it", async ({ page }) => {
  const say = await speakForDen(page);
  await logIn(page, "/apps/home-server/grafana");
  const link = page.getByRole("link", { name: "Change settings" });
  await expect(link).toBeVisible();
  const app: App = {
    id: "home-server/grafana",
    machineId: "home-server",
    name: "Grafana",
    state: "running",
    services: [],
    links: [],
    updateAvailable: false,
    actions: ["restart"],
  };
  await say("/api/events", "state", { apps: [app] });
  await expect(link).toBeHidden();
});

test("saving is on the left on a computer, and as wide as the page on every phone", async ({
  page,
  isMobile,
}) => {
  await logIn(page, "/apps/home-server/jellyfin/settings");
  await field(page, "TZ").fill("Europe/Rome");
  for (const width of isMobile ? [360, 412, 600] : [1280]) {
    await page.setViewportSize({ width, height: 800 });
    const button = (await save(page).boundingBox())!;
    const card = (await changes(page).boundingBox())!;
    expect(button.x - card.x).toBeLessThan(20);
    if (isMobile) expect(card.width - button.width).toBeLessThan(40);
    else expect(button.width).toBeLessThan(200);
  }
});

test("a connection says in a few words since when nothing answers", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/settings");
  const ago = (minutes: number) =>
    new Date(Date.now() - minutes * 60_000).toISOString();
  const silent = (name: string, minutes?: number): Connection => ({
    ...{ id: name, name, state: "failed", problem: `${name} doesn't answer.` },
    advice: "Restart the machine.",
    ...(minutes !== undefined && { answeredAt: ago(minutes) }),
  });
  const refused: Connection = {
    ...{ id: "github", name: "Updates", state: "failed" },
    ...{ problem: "GitHub refuses the token.", answeredAt: ago(130) },
  };
  await say("/api/events", "state", {
    connections: [
      ...[silent("Short", 1.5), silent("Long", 150), silent("Never")],
      refused,
    ],
  });
  const row = (name: string) =>
    page
      .getByRole("region", { name: "Connections" })
      .getByRole("listitem")
      .filter({ hasText: name });
  await expect(row("Short")).toHaveText(
    "ShortNo answer for 1 minNot connected",
  );
  await expect(row("Long")).toContainText(
    "No answer for 2 hr. Restart the machine.",
  );
  await expect(row("Never")).toContainText(
    "No answer yet. Restart the machine.",
  );
  await expect(row("Updates")).toContainText(
    "GitHub refuses the token.Last answered 2 hr ago",
  );
});
