import type { Page } from "@playwright/test";
import type { InstallPlan } from "../src/features/apps/install/shared.ts";
import { expect, logIn, speakForDen, test, title } from "./app.ts";

/** Both sizes share one pretend homelab, so each installs apps with names of its own. */
const nameFor = (name: string, isMobile: boolean) =>
  `${name} ${isMobile ? "small" : "large"}`;
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const field = (page: Page, name: string) =>
  page.getByRole("textbox", { name, exact: true });
/** Of an app that couldn't work behind the login, so nothing is chosen yet. */
const openToEveryone = (page: Page) =>
  page
    .getByRole("combobox", { name: "Who can open it" })
    .selectOption("Everyone");
const slow = { timeout: 20_000 };

test("an app from the catalog is installed, and says what to do first", async ({
  page,
  isMobile,
}) => {
  const name = nameFor("Films", isMobile);
  await logIn(page, "/apps");
  await page.getByRole("link", { name: "Install app" }).click();
  await expect(title(page, "Install app")).toBeFocused();
  await page.getByLabel("Search apps").fill("music on every");
  await expect(page.getByRole("link", { name: "Vaultwarden" })).toBeHidden();
  await page.getByRole("link", { name: "Jellyfin" }).click();

  // Jellyfin is there already, so the form proposes something that is free.
  await expect(field(page, "Name")).toHaveValue("Jellyfin 2");
  await expect(field(page, "Address")).toHaveValue("jellyfin-2.example.com");
  await field(page, "Name").fill(name);
  const host = `${name.toLowerCase().replace(" ", "-")}.example.com`;
  await expect(field(page, "Address")).toHaveValue(host);
  await openToEveryone(page);
  await field(page, "Where are your films and series?").fill("/srv/films");
  await button(page, "Review install").click();
  await expect(
    page.getByText("Write a folder on a pool of the machine"),
  ).toBeVisible();
  await expect(field(page, "Where are your films and series?")).toBeFocused();
  await field(page, "Where are your films and series?").fill("/mnt/tank/films");
  await page.getByRole("switch", { name: "Automatic updates" }).click();
  await button(page, "Review install").click();

  const review = page.getByRole("group", { name: "Review install" });
  await expect(review).toBeFocused();
  await expect(review.getByRole("region", { name: "Summary" })).toContainText(
    name,
  );
  await expect(review).toContainText(`https://${host}`);
  await expect(review).toContainText("/mnt/tank/films");
  await expect(review).toContainText("Automatic");
  await button(page, "compose.yaml").click();
  await expect(review.getByRole("region")).toHaveCount(3);
  await expect(review).toContainText("- /mnt/tank/films:/media");
  await button(page, `Install ${name}`).click();

  await expect(page.getByText(`${name} installed`)).toBeVisible(slow);
  await expect(page.getByText("Open Jellyfin, create your")).toBeVisible();
  await expect(page.getByRole("link", { name: /^Open app/ })).toHaveAttribute(
    "href",
    `https://${host}/`,
  );
  await page.getByRole("link", { name: "Show app" }).click();
  await expect(title(page, name)).toBeVisible();
  await expect(page.getByText("First step")).toBeVisible();
  await button(page, "Mark as done").click();
  await expect(page.getByText("First step")).toBeHidden();
  await page.reload();
  await expect(page.getByText("Automatic", { exact: true })).toBeVisible();
  await expect(page.getByText("First step")).toBeHidden();

  // Removing it takes it out of Git too, so nothing of it is left.
  await button(page, "Remove app").click();
  const question = page.getByRole("alertdialog", { name: `Remove ${name}?` });
  await question.getByRole("button", { name: "Remove app" }).click();
  await expect(title(page, `${name} is gone`)).toBeVisible(slow);
});

test("a password is typed or made up, and never comes back", async ({
  page,
  isMobile,
}) => {
  await logIn(page, "/install/miniflux");
  await field(page, "Name").fill(nameFor("News", isMobile));
  await openToEveryone(page);
  await button(page, "Review install").click();
  await expect(page.getByText("Fill this in.")).toBeVisible();
  const password = page.getByLabel("Your password", { exact: true });
  await expect(password).toBeFocused();
  await expect(password).toHaveAttribute("type", "password");
  await button(page, "Generate password for Your password").click();
  await expect(password).toHaveAttribute("type", "text");
  const value = await password.inputValue();
  expect(value.length).toBeGreaterThanOrEqual(16);

  const answer = page.waitForResponse("**/api/install/plan");
  await button(page, "Review install").click();
  expect(await (await answer).text()).not.toContain(value);
  await expect(page.getByText("2, and only")).toBeVisible();
  await button(page, "Back").click();
  await expect(password).toHaveValue(value);

  // Back in the browser does the same, and only then asks about leaving.
  await button(page, "Review install").click();
  await expect(page.getByText("2, and only")).toBeVisible();
  await page.goBack();
  await expect(password).toHaveValue(value);
  await expect(button(page, "Review install")).toBeFocused();
  await page.goBack();
  await expect(
    page.getByRole("alertdialog", { name: "Discard this install?" }),
  ).toBeVisible();
});

/** Two apps can't open the same port, so each size has its own. */
const pastedWith = (port: number) => `services:
  web:
    image: ghcr.io/example/notes
    ports: ["8080:3000", "${port}:53/udp"]
    environment:
      DB_PASSWORD: hunter2 hunter2
      SITE: \${SITE:?}
      MAIL: \${MAIL}
    volumes:
      - data:/data
      - ./notes.conf:/etc/notes.conf
      - ./Pagefile:/Pagefile
      - /home/sam/films:/films
volumes: { data: {} }
`;

test("a pasted Compose file is changed to fit, with a reason for each change", async ({
  page,
  isMobile,
}) => {
  const name = nameFor("Notes", isMobile);
  const port = isMobile ? 5301 : 5302;
  const pasted = pastedWith(port);
  await logIn(page, "/install");
  await page.getByRole("link", { name: "Another app" }).click();
  const text = field(page, "Text of the Compose file");
  await expect(button(page, "Read file")).toBeDisabled();
  await text.fill(pasted.replace("image:", "imag:"));
  await button(page, "Read file").click();
  await expect(page.getByText('"imag" isn\'t allowed here.')).toBeVisible();
  await page.getByRole("button", { name: "Go to line" }).last().click();
  await expect(text).toBeFocused();
  await text.fill(pasted);
  await button(page, "Read file").click();

  await expect(page.getByRole("form", { name: "Your answers" })).toBeFocused();
  await expect(field(page, "Name")).toHaveValue("Notes");
  await expect(field(page, "Port in the app")).toHaveValue("3000");
  await field(page, "Name").fill(name);
  await button(page, "Review install").click();
  // The other variable may stay empty.
  await expect(page.getByText("Fill this in.")).toHaveCount(3);
  await page
    .getByLabel("Type of Pagefile")
    .selectOption({ label: "An empty folder" });
  await expect(page.getByText("Fill this in.")).toHaveCount(2);
  await expect(field(page, "Content of Pagefile")).toBeHidden();
  await field(page, "SITE").fill("My site");
  await field(page, "Content of notes.conf").fill("a = 1\n");
  await button(page, "Review install").click();

  const review = page.getByRole("group", { name: "Review install" });
  for (const change of [
    "The value of DB_PASSWORD is encrypted.",
    "The app has its own folder for data: data.",
    "Pagefile is an empty folder in the data of the app.",
    "The file notes.conf is in Git next to the Compose file.",
    "Each image stays at the version of today: notes 4.2.0.",
    "The machine doesn't open port 8080.",
  ]) {
    await expect(review.getByText(change)).toBeVisible();
  }
  await expect(review).toContainText(`${port}/udp`);
  await expect(review).not.toContainText("hunter2");
  await button(page, `Install ${name}`).click();
  await expect(page.getByText(`${name} installed`)).toBeVisible(slow);
});

test("an install that doesn't work can be tried again with other answers", async ({
  page,
  isMobile,
}) => {
  const name = nameFor("Broken", isMobile);
  await logIn(page, "/install/uptime-kuma");
  await field(page, "Name").fill(name);
  await openToEveryone(page);
  await button(page, "Review install").click();
  await button(page, `Install ${name}`).click();
  await expect(page.getByRole("group", { name: "Install" })).toBeFocused();
  await expect(page.getByText("Saving the app in Git")).toBeVisible(slow);
  await expect(page.getByText(`Couldn't install ${name}`)).toBeVisible(slow);
  await expect(
    page.getByText(`Nothing of ${name} is left on the machine or in Git.`),
  ).toBeVisible();
  await button(page, "Change answers").click();
  await expect(page.getByRole("form", { name: "Your answers" })).toBeFocused();
  await expect(field(page, "Name")).toHaveValue(name);
  // The name is free again.
  await button(page, "Review install").click();
  await expect(button(page, `Install ${name}`)).toBeVisible();
});

test("a plan that isn't true anymore is shown again before anything happens", async ({
  page,
  isMobile,
}) => {
  const name = nameFor("Money", isMobile);
  await logIn(page, "/install/actual-budget");
  await field(page, "Name").fill(name);
  // As if somebody had changed something in Git since.
  await page.route("**/api/install/plan", async (route) => {
    const answer = await route.fetch();
    const plan = (await answer.json()) as InstallPlan;
    await route.fulfill({ json: { ...plan, id: "another" } });
  });
  await button(page, "Review install").click();
  await button(page, `Install ${name}`).click();
  await expect(
    page.getByText("Something has changed since you looked."),
  ).toBeVisible();
  await page.unroute("**/api/install/plan");
});

test("what was typed isn't lost without a question", async ({ page }) => {
  await logIn(page, "/install/mealie");
  await field(page, "Name").fill("Kitchen");
  await page.getByRole("link", { name: "Install app" }).click();
  const question = page.getByRole("alertdialog", {
    name: "Discard this install?",
  });
  await question.getByRole("button", { name: "Cancel" }).click();
  await expect(field(page, "Name")).toHaveValue("Kitchen");
  await page.getByRole("link", { name: "Install app" }).click();
  await question.getByRole("button", { name: "Discard install" }).click();
  await expect(title(page, "Install app")).toBeVisible();
});

test("a machine that can't be used says why, and without one there is a way to add it", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/install/mealie");
  await expect(field(page, "Name")).toBeVisible();
  // It has been off for days.
  await page.getByLabel("Machine").selectOption({ label: "Workshop server" });
  await expect(page.getByText("Workshop server doesn't answer.")).toBeVisible();
  await expect(button(page, "Review install")).toBeHidden();

  await say("/api/events", "state", { machines: [], apps: [] });
  await expect(page.getByText("No machine for apps yet")).toBeVisible();
  await expect(page.getByRole("link", { name: "Add machine" })).toBeVisible();
});

test("Back leads from the answers to the file, and from the review to the answers", async ({
  page,
}) => {
  await logIn(page, "/install");
  await page.getByRole("link", { name: "Another app" }).click();
  const text = field(page, "Text of the Compose file");
  const compose = `services:
  bot:
    image: ghcr.io/example/notes:4.2.0
    environment: { KEY: "\${KEY}" }
`;
  await text.fill(compose);
  await field(page, "Content of .env (optional)").fill('KEY="x');
  await button(page, "Read file").click();
  await expect(
    page.getByText("Line 1: The value of KEY has a quote that never ends."),
  ).toBeVisible();
  await field(page, "Content of .env (optional)").fill("");
  await button(page, "Read file").click();
  await expect(page.getByLabel("KEY (optional)")).toHaveValue("");
  await page.getByLabel("Service that people open").selectOption("");
  await button(page, "Review install").click();
  await expect(
    page.getByRole("group", { name: "Review install" }),
  ).toBeFocused();
  await page.goBack();
  await expect(field(page, "Name")).toBeVisible();
  await page.goBack();
  await expect(text).toHaveValue(compose);
  await page.goBack();
  await expect(
    page.getByRole("alertdialog", { name: "Discard this install?" }),
  ).toBeVisible();
});

test("the catalog explains GitHub setup without losing the chosen app", async ({
  page,
}) => {
  await page.route("**/api/install/catalog", async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), needsGitHub: true },
    });
  });
  await page.route("**/api/install/site?*", (route) =>
    route.fulfill({
      json: {
        needsGitHub: true,
        problem: "GitHub isn't connected.",
        taken: [],
        hosts: [],
        pools: [],
      },
    }),
  );
  await logIn(page, "/install");
  const setup = page.getByRole("link", { name: /Open setup instructions/ });
  await expect(setup).toBeVisible();
  await expect(setup).toHaveAttribute("target", "_blank");
  await page.getByRole("link", { name: "Mealie" }).click();
  await expect(page).toHaveURL(/install\/mealie$/);
  await expect(setup).toBeVisible();
  await expect(button(page, "Review install")).toBeHidden();
  await page.unroute("**/api/install/site?*");
  await page.unroute("**/api/install/catalog");
  await page.reload();
  await expect(field(page, "Name")).toHaveValue(/^Mealie/);
  await expect(setup).toHaveCount(0);
});
