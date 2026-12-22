import type { Page, Route } from "@playwright/test";
import type {
  App,
  DenState,
  Install,
  Machine,
  Operation,
} from "../src/core/types.ts";
import type {
  CatalogEntry,
  ContinueRequest,
  InstallForm,
  InstallPlan,
  InstallRequest,
  Removal,
} from "../src/features/apps/install/shared.ts";
import { expect, logIn, speakForDen, test, title } from "./app.ts";

// The den is made up here, so that a test decides what fails and when, and both sizes can run at once.

const machine = (id: string, name: string): Machine => ({
  id,
  name,
  online: true,
  capabilities: ["apps", "installs"],
});
const home = machine("home-server", "Home server");
const cloud = machine("cloud-server", "Cloud server");
const appId = "home-server/jellyfin";

const templates: CatalogEntry[] = [
  {
    id: "jellyfin",
    name: "Jellyfin",
    description: "Films, series and music on every screen",
    group: "Media",
    website: "https://jellyfin.org",
    questions: [
      {
        id: "films",
        kind: "folder",
        label: "Folder with films",
        hint: "Jellyfin can read it and not change it.",
      },
      { id: "zone", kind: "time-zone", label: "Time zone" },
      {
        id: "admin_password",
        kind: "password",
        label: "Password for the admin",
      },
    ],
  },
  {
    id: "vaultwarden",
    name: "Vaultwarden",
    description: "Passwords for the whole family",
    group: "Security",
    website: "https://github.com/dani-garcia/vaultwarden",
    questions: [],
  },
];

const site: InstallForm = {
  takenNames: ["nextcloud"],
  address: "name",
  domain: "example.com",
  places: [{ id: "tank", path: "/mnt/tank/apps", freeBytes: 2.1e12 }],
};

const plan: InstallPlan = {
  id: "plan-1",
  files: [
    {
      path: "home/jellyfin/compose.yaml",
      text: "services:\n  jellyfin:\n    image: jellyfin/jellyfin:10.11.5\n",
      isNew: true,
    },
    {
      path: "komodo/stacks.toml",
      text: 'name = "jellyfin"\n',
      isNew: false,
      diff: '--- a/komodo/stacks.toml\n+++ b/komodo/stacks.toml\n@@ -1,1 +1,2 @@\n name = "wiki"\n+name = "jellyfin"\n',
    },
  ],
  dataPath: "/mnt/tank/apps/jellyfin",
  usesKept: false,
  secrets: ["JELLYFIN_ADMIN_PASSWORD"],
  url: "https://jellyfin.example.com",
  notes: ["The films aren't part of the app's data."],
};

const operation = (change: Partial<Operation> = {}): Operation => ({
  id: "z-install",
  action: "install",
  title: "Install Jellyfin",
  target: { kind: "app", id: appId, name: "Jellyfin" },
  status: "running",
  steps: [
    { title: "Saving the passwords", status: "succeeded" },
    { title: "Making the folders", status: "running" },
    { title: "Starting the app", status: "waiting" },
  ],
  startedAt: new Date().toISOString(),
  ...change,
});
const failed = operation({
  status: "failed",
  finishedAt: new Date().toISOString(),
  problem: "The disk of Home server is full. Make room and try again.",
  steps: [
    { title: "Saving the passwords", status: "succeeded" },
    { title: "Making the folders", status: "failed" },
    { title: "Starting the app", status: "waiting" },
  ],
});

const install = (change: Partial<Install> = {}): Install => ({
  id: appId,
  machineId: "home-server",
  name: "Jellyfin",
  state: "installing",
  has: ["secrets"],
  since: new Date(Date.now() - 3 * 86_400_000).toISOString(),
  ...change,
});

const app: App = {
  id: appId,
  machineId: "home-server",
  name: "Jellyfin",
  state: "running",
  services: [],
  links: [{ label: "Jellyfin", url: "https://jellyfin.example.com" }],
  updateAvailable: false,
  actions: ["restart", "stop"],
};

type Answer = { status?: number; body: unknown };

/** Answers in place of the den, and keeps what it was asked. The last answer is given again. */
async function answer<T>(page: Page, path: string, ...answers: Answer[]) {
  const asked: T[] = [];
  await page.route(
    (url) => url.pathname === path,
    async (route: Route) => {
      asked.push(route.request().postDataJSON() as T);
      const { status = 200, body } =
        answers[Math.min(asked.length, answers.length) - 1]!;
      await route.fulfill({ status, json: body });
    },
  );
  return asked;
}

/** Logs in with a den that has these things, and opens a page of it. */
async function open(
  page: Page,
  path: string,
  state: Partial<DenState> = {},
  form: InstallForm = site,
) {
  const say = await speakForDen(page);
  await answer(page, "/api/install/catalog", { body: { templates } });
  await answer(page, "/api/install/site", { body: form });
  await logIn(page, path);
  // The real state has to be there first, because it would replace this one.
  await expect
    .poll(() =>
      page.evaluate(() => document.body.innerText.includes("Loading")),
    )
    .toBe(false);
  const tell = (next: Partial<DenState>) => say("/api/events", "state", next);
  await tell({
    connections: [],
    machines: [home],
    apps: [{ ...app, id: "home-server/nextcloud", name: "Nextcloud" }],
    installs: [],
    operations: [],
    alerts: [],
    ...state,
  });
  return tell;
}

const text = (page: Page, name: string) =>
  page.getByRole("textbox", { name, exact: true });
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });
const card = (page: Page, name: string) =>
  page.getByRole("region", { name, exact: true });

async function expectNoSidewaysScrolling(page: Page) {
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - innerWidth,
    ),
  ).toBeLessThanOrEqual(0);
}

async function fillJellyfin(page: Page) {
  await text(page, "Folder with films").fill("/mnt/tank/films");
  await text(page, "Password for the admin").fill("correct horse");
}

test("an app is found, set up, looked at and installed", async ({ page }) => {
  const plans = await answer<InstallRequest>(page, "/api/install/plan", {
    body: plan,
  });
  const starts = await answer<InstallRequest & { plan: string }>(
    page,
    "/api/install/start",
    { body: operation() },
  );
  const tell = await open(page, "/apps");
  await page.getByRole("link", { name: "Install app" }).click();
  await expect(title(page, "Install app")).toBeFocused();
  await text(page, "Search apps").fill("films");
  await expect(page.getByRole("link", { name: "Vaultwarden" })).toBeHidden();
  await page.getByRole("link", { name: "Jellyfin" }).click();

  await expect(title(page, "Install Jellyfin")).toBeVisible();
  await expect(text(page, "Name")).toHaveValue("jellyfin");
  await expect(text(page, "Address")).toHaveValue("jellyfin.example.com");
  // There is one machine and one place, so there is nothing to choose.
  await expect(page.getByLabel("Machine")).toHaveCount(0);
  await expect(page.getByLabel("Folder for its data")).toHaveCount(0);
  await expect(page.getByLabel("Time zone")).toHaveValue(
    await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone),
  );
  await fillJellyfin(page);
  await button(page, "Review install").click();

  const review = page.getByRole("group", { name: "Review install" });
  await expect(review).toBeFocused();
  await expect(card(page, "Review")).toContainText("/mnt/tank/apps/jellyfin");
  await expect(card(page, "Review")).toContainText("JELLYFIN_ADMIN_PASSWORD");
  await expect(review).toContainText("The films aren't part of the app's data");
  await expect(review.getByText("jellyfin/jellyfin:10.11.5")).toBeHidden();
  await button(page, "Show file home/jellyfin/compose.yaml").click();
  await expect(review.getByText("jellyfin/jellyfin:10.11.5")).toBeVisible();
  await button(page, "Show file komodo/stacks.toml").click();
  await expect(review).toContainText('Added: name = "jellyfin"');

  // Both ways back keep what was typed.
  await button(page, "Back").click();
  await expect(button(page, "Review install")).toBeFocused();
  await expect(text(page, "Password for the admin")).toHaveValue(
    "correct horse",
  );
  await button(page, "Review install").click();
  await expect(review).toBeVisible();
  await page.goBack().catch(() => {});
  await expect(text(page, "Folder with films")).toHaveValue("/mnt/tank/films");
  await button(page, "Review install").click();

  const kept = await page.evaluate(() => JSON.stringify(localStorage));
  expect(kept + page.url()).not.toContain("correct horse");

  await button(page, "Install Jellyfin").click();
  await tell({ installs: [install()], operations: [operation()] });
  await expect(page).toHaveURL(/\/apps\/home-server\/jellyfin$/);
  await expect(title(page, "Jellyfin")).toBeVisible();
  await expect(card(page, "State")).toContainText("Making the folders");
  expect(plans[0]).toMatchObject({
    machine: "home-server",
    name: "jellyfin",
    template: "jellyfin",
    address: "jellyfin.example.com",
    place: "tank",
    answers: { films: "/mnt/tank/films", admin_password: "correct horse" },
  });
  expect(starts).toEqual([{ ...plans.at(-1), plan: "plan-1" }]);

  // The page of the app takes over, and still says how it went.
  const done = operation({
    status: "succeeded",
    finishedAt: new Date().toISOString(),
    steps: [{ title: "Starting the app", status: "succeeded" }],
  });
  await tell({ installs: [], apps: [app], operations: [done] });
  await expect(button(page, "Stop app")).toBeVisible();
  await expect(card(page, "State").getByRole("status")).toContainText(" in ");
  // Back doesn't lead to the form again.
  await page.goBack().catch(() => {});
  await expect(title(page, "Install app")).toBeVisible();
});

test("wrong answers stand next to their fields", async ({ page }) => {
  await answer(
    page,
    "/api/install/plan",
    {
      status: 422,
      body: {
        mistakes: [
          { field: "address", text: "Nextcloud has this address." },
          { field: "films", text: "This folder doesn't exist." },
        ],
      },
    },
    { body: plan },
  );
  await open(page, "/apps/install/jellyfin");
  const name = text(page, "Name");
  await name.fill("nextcloud");
  // At once, without leaving the field.
  await expect(name).toHaveAccessibleDescription("This name is taken.");
  await name.fill("My Films");
  await button(page, "Review install").click();
  await expect(name).toBeFocused();
  await expect(name).toHaveAccessibleDescription(/only lower-case letters/);
  await expect(text(page, "Folder with films")).toHaveAccessibleDescription(
    /This can't be empty\./,
  );
  await name.fill("films");
  await expect(text(page, "Address")).toHaveValue("films.example.com");
  await fillJellyfin(page);
  await button(page, "Review install").click();

  await expect(text(page, "Address")).toBeFocused();
  await expect(text(page, "Address")).toHaveAccessibleDescription(
    "Nextcloud has this address.",
  );
  await expect(text(page, "Folder with films")).toHaveAccessibleDescription(
    /This folder doesn't exist\./,
  );
  await text(page, "Address").fill("tv.example.com");
  await expect(page.getByText("Nextcloud has this address.")).toBeHidden();
  await button(page, "Review install").click();
  await expect(card(page, "Review")).toBeVisible();
});

test("a plan that has changed is looked at again", async ({ page }) => {
  await answer(
    page,
    "/api/install/plan",
    { body: plan },
    { body: { ...plan, id: "plan-2", dataPath: "/mnt/tank/apps/jellyfin-b" } },
  );
  const starts = await answer<{ plan: string }>(
    page,
    "/api/install/start",
    {
      status: 409,
      body: { problem: "Something has changed since you looked." },
    },
    { body: operation() },
  );
  const tell = await open(page, "/apps/install/jellyfin");
  await fillJellyfin(page);
  await button(page, "Review install").click();
  await button(page, "Install Jellyfin").click();
  await expect(page.getByRole("alert")).toContainText("Something has changed");
  await expect(card(page, "Review")).toContainText("jellyfin-b");
  await button(page, "Install Jellyfin").click();
  await tell({ installs: [install()], operations: [operation()] });
  await expect(title(page, "Jellyfin")).toBeVisible();
  expect(starts.map(({ plan }) => plan)).toEqual(["plan-1", "plan-2"]);
});

test("leaving a half filled form asks", async ({ page }) => {
  await open(page, "/apps/install");
  await page.getByRole("link", { name: "Jellyfin" }).click();
  // Nothing is typed yet.
  await page.getByRole("link", { name: "Install app" }).click();
  await page.getByRole("link", { name: "Jellyfin" }).click();
  await text(page, "Name").fill("films");
  const question = page.getByRole("alertdialog", {
    name: "Discard this install?",
  });
  await page.goBack().catch(() => {});
  await question.getByRole("button", { name: "Cancel" }).click();
  await expect(text(page, "Name")).toHaveValue("films");
  await page.getByRole("link", { name: "Install app" }).click();
  await question.getByRole("button", { name: "Discard install" }).click();
  await expect(title(page, "Install app")).toBeVisible();
});

test("the machine, a number and a place are asked for only where they matter", async ({
  page,
}) => {
  const plans = await answer<InstallRequest>(page, "/api/install/plan", {
    body: plan,
  });
  await open(
    page,
    "/apps/install/vaultwarden",
    { machines: [home, cloud] },
    {
      takenNames: ["vaultwarden"],
      address: "number",
      machineAddress: "192.168.1.20",
      places: [
        { id: "tank", path: "/mnt/tank/apps", freeBytes: 2.1e12 },
        { id: "fast", path: "/mnt/fast/apps" },
      ],
    },
  );
  await page.getByLabel("Machine").selectOption("Cloud server");
  await expect(text(page, "Name")).toHaveValue("vaultwarden-2");
  await expect(text(page, "Address")).toHaveValue("192.168.1.20");
  await button(page, "Review install").click();
  await expect(text(page, "Number")).toBeFocused();
  await text(page, "Number").fill("8222");
  await expect(page.getByText("Opens at 192.168.1.20:8222")).toBeVisible();
  await page.getByLabel("Folder for its data").selectOption("fast");
  await button(page, "Review install").click();
  await expect(card(page, "Review")).toContainText("Cloud server");
  expect(plans[0]).toMatchObject({
    machine: "cloud-server",
    number: 8222,
    place: "fast",
  });
});

test("a Compose file of one's own is checked and completed", async ({
  page,
}) => {
  const plans = await answer<InstallRequest>(
    page,
    "/api/install/plan",
    {
      status: 422,
      body: {
        mistakes: [{ field: "DB_PASSWORD", text: "Enter a value." }],
      },
    },
    { body: { ...plan, secrets: ["WIKI_DB_PASSWORD"] } },
  );
  await open(page, "/apps/install");
  await page.getByRole("link", { name: "Use your own Compose file" }).click();
  const file = text(page, "Compose file");
  await button(page, "Review install").click();
  await expect(file).toBeFocused();
  await expect(file).toHaveAccessibleDescription("Paste a Compose file.");

  await file.fill("services:\n  wiki:\n    imag: wiki:3\n");
  await expect(page.getByText("Line 3", { exact: true })).toBeVisible();
  await button(page, "Go to line").first().click();
  await expect(file).toBeFocused();

  await file.fill(
    "services:\n  db:\n    image: postgres:17\n    environment:\n      POSTGRES_PASSWORD: ${DB_PASSWORD}\n  wiki:\n    image: wiki:3\n    ports: ['8080:3000']\n",
  );
  await expect(button(page, "Go to line")).toHaveCount(0);
  await expect(text(page, "Name")).toHaveValue("wiki");
  await expect(page.getByLabel("Service to open")).toHaveValue("wiki");
  await expect(text(page, "Listens on")).toHaveValue("3000");
  await button(page, "Review install").click();

  const password = card(page, "Missing values").getByLabel("DB_PASSWORD", {
    exact: true,
  });
  await expect(password).toBeFocused();
  await password.fill("correct horse");
  await button(page, "Review install").click();
  await expect(button(page, "Install wiki")).toBeVisible();
  expect(plans[1]).toMatchObject({
    name: "wiki",
    opens: { service: "wiki", port: 3000 },
    answers: { DB_PASSWORD: "correct horse" },
  });
  expect(plans[1]).not.toHaveProperty("template");
});

test("an install that stopped says why and goes on", async ({ page }) => {
  const continued = await answer<ContinueRequest>(
    page,
    "/api/install/continue",
    { body: operation() },
  );
  const stopped = install({ state: "unfinished", dataBytes: 3.2e9 });
  const tell = await open(page, "/apps", {
    installs: [stopped],
    operations: [failed],
  });
  await page
    .getByRole("link", { name: "Continue install of Jellyfin" })
    .click();
  await expect(card(page, "State")).toContainText("Install not finished");
  await expect(card(page, "State")).toContainText("The disk of Home server is");
  await button(page, "Try again").click();
  await expect.poll(() => continued).toEqual([{ id: appId }]);
  await tell({ installs: [install()], operations: [operation()] });
  await expect(button(page, "Try again")).toBeHidden();
  await expect(card(page, "State")).toContainText("Making the folders");
});

test("a password that is needed again is typed again", async ({ page }) => {
  const continued = await answer<ContinueRequest>(
    page,
    "/api/install/continue",
    {
      status: 422,
      body: {
        mistakes: [{ field: "admin", text: "Use at least 8 characters." }],
      },
    },
    { body: operation() },
  );
  await open(page, "/apps/home-server/jellyfin", {
    installs: [
      install({
        state: "unfinished",
        needs: [{ id: "admin", label: "Password for the admin" }],
      }),
    ],
    operations: [failed],
  });
  const password = text(page, "Password for the admin");
  await button(page, "Try again").click();
  await expect(password).toBeFocused();
  expect(continued).toEqual([]);
  await password.fill("short");
  await button(page, "Try again").click();
  await expect(password).toHaveAccessibleDescription(
    "Use at least 8 characters.",
  );
  await password.fill("correct horse");
  await button(page, "Try again").click();
  await expect
    .poll(() => continued.at(-1))
    .toEqual({ id: appId, answers: { admin: "correct horse" } });
});

const removal: Removal = {
  id: "removal-1",
  files: ["home/jellyfin/compose.yaml"],
  data: { bytes: 3.2e9 },
  secrets: 1,
};

test("removing what is unfinished keeps the data unless told otherwise", async ({
  page,
}) => {
  await answer(page, "/api/apps/removal", { body: removal });
  const removed = await answer(page, "/api/apps/remove", {
    body: operation({ action: "remove" }),
  });
  await open(page, "/apps/home-server/jellyfin", {
    installs: [install({ state: "unfinished" })],
    operations: [failed],
  });
  await button(page, "Remove").click();
  const question = page.getByRole("alertdialog", { name: "Remove Jellyfin?" });
  await question.getByRole("button", { name: "Remove app" }).click();
  await expect(question).toBeHidden();
  await button(page, "Remove").click();
  await question.getByRole("radio", { name: /Delete its data too/ }).click();
  await question.getByRole("button", { name: "Remove app and data" }).click();
  await expect(question).toBeHidden();
  expect(removed).toEqual([
    { id: appId, seen: "removal-1", deleteData: false },
    { id: appId, seen: "removal-1", deleteData: true },
  ]);
});

test("a removal that stopped asks again only about the data", async ({
  page,
}) => {
  await answer(
    page,
    "/api/apps/removal",
    { body: removal },
    { body: { ...removal, data: undefined } },
  );
  const continued = await answer<ContinueRequest>(
    page,
    "/api/install/continue",
    { body: operation({ action: "remove" }) },
  );
  await open(page, "/apps", { installs: [install({ state: "removing" })] });
  await page.getByRole("link", { name: "Continue removing Jellyfin" }).click();
  await expect(card(page, "State")).toContainText("Removal not finished");
  await button(page, "Continue removing").click();
  const question = page.getByRole("alertdialog", {
    name: "Delete 3.2 GB of Jellyfin?",
  });
  await question.getByRole("button", { name: "Cancel" }).click();
  expect(continued).toEqual([]);
  await button(page, "Continue removing").click();
  await expect.poll(() => continued).toEqual([{ id: appId }]);
});

test("kept data is deleted or used again", async ({ page }) => {
  await answer(page, "/api/apps/removal", { body: removal });
  const removed = await answer(page, "/api/apps/remove", {
    body: operation({ action: "remove" }),
  });
  await open(page, "/apps", {
    installs: [install({ state: "kept", dataBytes: 3.2e9 })],
  });
  await expect(card(page, "Unfinished installs")).toHaveCount(0);
  await expect(card(page, "Kept data")).toContainText("Home server · 3.2 GB");
  await button(page, "Delete data of Jellyfin").click();
  const question = page.getByRole("alertdialog", {
    name: "Delete 3.2 GB of Jellyfin?",
  });
  await question.getByRole("button", { name: "Delete data" }).click();
  await expect(question).toBeHidden();
  expect(removed).toEqual([{ id: appId, seen: "removal-1", deleteData: true }]);

  await card(page, "Kept data").getByRole("link", { name: "Jellyfin" }).click();
  await expect(card(page, "State")).toContainText("Removed, data kept");
  await page.getByRole("link", { name: "Install again" }).click();
  await page.getByRole("link", { name: "Vaultwarden" }).click();
  // The name leads to the data, whatever the app is called in the catalog.
  await expect(text(page, "Name")).toHaveValue("jellyfin");
});

test("nothing is offered where nothing can be installed", async ({ page }) => {
  await open(page, "/apps", {
    machines: [{ ...home, capabilities: ["apps"] }],
  });
  await expect(page.getByRole("link", { name: "Install app" })).toHaveCount(0);
  await expect(card(page, "Kept data")).toHaveCount(0);
});

test("everything fits on the narrowest phone", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await answer(page, "/api/install/plan", {
    body: {
      ...plan,
      secrets: ["A_REMARKABLY_LONG_NAME_FOR_THE_PASSWORD_OF_THE_ADMIN"],
    },
  });
  const long = "photo-library-with-a-remarkably-long-name-that-someone-chose";
  await open(
    page,
    "/apps",
    {
      installs: [
        install({ id: `home-server/${long}`, name: long, state: "unfinished" }),
        install({ state: "kept", dataBytes: 3.2e9 }),
      ],
    },
    { ...site, address: "number", machineAddress: "192.168.1.20" },
  );
  await expect(card(page, "Kept data")).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await page.getByRole("link", { name: "Install app" }).click();
  await expect(page.getByRole("link", { name: "Vaultwarden" })).toBeVisible();
  await expectNoSidewaysScrolling(page);
  await page.getByRole("link", { name: "Jellyfin" }).click();
  await text(page, "Number").fill("8096");
  await fillJellyfin(page);
  await expectNoSidewaysScrolling(page);
  await button(page, "Review install").click();
  await button(page, "Show file home/jellyfin/compose.yaml").click();
  await expectNoSidewaysScrolling(page);
});
