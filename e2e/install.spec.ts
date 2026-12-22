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

// Most tests use the sample den. This one is made up, for what the sample can't play.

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
  takenAddresses: ["nextcloud.example.com"],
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

/** The desktop and the phone run at the same time and share one den, so each has names of its own. */
const nameFor = (start: string, isMobile: boolean) =>
  `${start}-${isMobile ? "phone" : "desktop"}`;

test("an app is found, set up, looked at and installed", async ({
  page,
  isMobile,
}) => {
  test.setTimeout(60_000);
  const name = nameFor("news", isMobile);
  await logIn(page, "/apps");
  await page.getByRole("link", { name: "Install app" }).click();
  await expect(title(page, "Install app")).toBeFocused();
  await expect(page).toHaveURL(/\/install$/);
  await expect(
    page
      .getByRole("navigation", { name: "Main" })
      .getByRole("link", { name: "Apps" }),
  ).toHaveAttribute("aria-current", "page");
  await text(page, "Search apps").fill("websites you follow");
  await expect(page.getByRole("link", { name: "Vaultwarden" })).toBeHidden();
  await page.getByRole("link", { name: "Miniflux" }).click();

  await expect(title(page, "Install Miniflux")).toBeVisible();
  await expect(text(page, "Name")).toHaveValue("miniflux");
  await text(page, "Name").fill(name);
  await expect(text(page, "Address")).toHaveValue(`${name}.example.com`);
  // There is one place for data, so there is nothing to choose.
  await expect(page.getByLabel("Folder for its data")).toHaveCount(0);
  await expect(text(page, "Your user name")).toHaveValue("admin");
  await text(page, "Your password").fill("correct horse");
  await button(page, "Review install").click();

  const review = page.getByRole("group", { name: "Review install" });
  await expect(review).toBeFocused();
  await expect(card(page, "Review")).toContainText(`/apps/${name}`);
  await expect(card(page, "Review")).toContainText("_ADMIN_PASSWORD");
  await expect(review.getByText(/image: .*miniflux/)).toHaveCount(0);
  await page
    .getByRole("button", { name: /^Show file .*compose\.yaml$/ })
    .click();
  await expect(review.getByText(/image: .*miniflux/)).toBeVisible();

  // Both ways back keep what was typed.
  await button(page, "Back").click();
  await expect(button(page, "Review install")).toBeFocused();
  await expect(text(page, "Your password")).toHaveValue("correct horse");
  await button(page, "Review install").click();
  await expect(review).toBeVisible();
  await page.goBack().catch(() => {});
  await expect(text(page, "Name")).toHaveValue(name);
  await button(page, "Review install").click();

  const kept = await page.evaluate(() => JSON.stringify(localStorage));
  expect(kept + page.url()).not.toContain("correct horse");

  await button(page, "Install Miniflux").click();
  await expect(page).toHaveURL(new RegExp(`/apps/home-server/${name}$`));
  await expect(card(page, "State")).toContainText("Saving the passwords");

  // The page of the app takes over, and still says how it went and what to do first.
  await expect(button(page, "Stop app")).toBeVisible({ timeout: 30_000 });
  await expect(card(page, "State").getByRole("status")).toContainText(
    /installed in/,
    { timeout: 15_000 },
  );
  const first = page.getByText("add your first feed");
  await expect(first).toBeVisible();
  // Back doesn't lead to the form again.
  await page.goBack().catch(() => {});
  await expect(title(page, "Install app")).toBeVisible();

  // It stays until someone says that it's done, and then it's gone for good.
  await page.goto(`/apps/home-server/${name}`);
  await expect(first).toBeVisible();
  await button(page, "Done").click();
  await expect(first).toBeHidden();
  await expect(page.getByRole("heading", { level: 1 })).toBeFocused();
  await page.reload();
  await expect(button(page, "Stop app")).toBeVisible();
  await expect(first).toBeHidden();
});

test("wrong answers stand next to their fields", async ({ page }) => {
  await logIn(page, "/install/miniflux");
  const name = text(page, "Name");
  const password = text(page, "Your password");
  // The other Miniflux is on another machine, so only its address is taken.
  await expect(page.getByLabel("Machine")).toHaveValue("home-server");
  await expect(name).toHaveValue("miniflux");
  await expect(text(page, "Address")).toHaveValue("miniflux-2.example.com");
  await name.fill("nextcloud");
  // At once, without leaving the field.
  await expect(name).toHaveAccessibleDescription("This name is taken.");
  await name.fill("My Films");
  await button(page, "Review install").click();
  await expect(name).toBeFocused();
  await expect(name).toHaveAccessibleDescription(/only lower-case letters/);
  await expect(password).toHaveAccessibleDescription(/This can't be empty\./);
  await name.fill("wrong");
  await expect(text(page, "Address")).toHaveValue("wrong.example.com");
  await text(page, "Address").fill("nextcloud.example.com");
  await password.fill("short");
  await button(page, "Review install").click();

  // These come from the den.
  await expect(text(page, "Address")).toBeFocused();
  await expect(text(page, "Address")).toHaveAccessibleDescription(
    "Nextcloud has this address already.",
  );
  await expect(password).toHaveAccessibleDescription(
    /Use at least 8 characters\./,
  );
  await password.fill("correct horse");
  await text(page, "Address").fill("wrong.example.com");
  await expect(page.getByText("has this address already")).toBeHidden();
  await button(page, "Review install").click();
  await expect(card(page, "Review")).toBeVisible();
});

test("a plan that has changed is looked at again", async ({
  page,
  isMobile,
}) => {
  const name = nameFor("vault", isMobile);
  await logIn(page, "/install/vaultwarden");
  // The first plan that the person sees isn't the one that the den would make.
  await page.route(
    "**/api/install/plan",
    async (route) => {
      const response = await route.fetch();
      const real = (await response.json()) as InstallPlan;
      await route.fulfill({ json: { ...real, id: "old", dataPath: "/old" } });
    },
    { times: 1 },
  );
  await text(page, "Name").fill(name);
  await button(page, "Review install").click();
  await expect(card(page, "Review")).toContainText("/old");
  await button(page, "Install Vaultwarden").click();
  await expect(page.getByRole("alert")).toContainText("Something has changed");
  await expect(card(page, "Review")).toContainText(`/apps/${name}`);
  await button(page, "Install Vaultwarden").click();
  await expect(page).toHaveURL(new RegExp(`/apps/home-server/${name}$`));
  await expect(card(page, "State")).toContainText("Installing");
});

test("leaving a half filled form asks", async ({ page }) => {
  await open(page, "/install");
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
    "/install/vaultwarden",
    { machines: [home, cloud] },
    {
      takenNames: ["vaultwarden"],
      takenAddresses: [],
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
  await logIn(page, "/install");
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
  await expect(card(page, "Review")).toContainText("WIKI_DB_PASSWORD");
  await expect(card(page, "Review")).toContainText("https://wiki.example.com");

  // What only works in the background needs no address.
  await button(page, "Back").click();
  await page.getByLabel("Service to open").selectOption("");
  await expect(text(page, "Listens on")).toHaveCount(0);
  await expect(text(page, "Address")).toHaveCount(0);
  await button(page, "Review install").click();
  await expect(card(page, "Review")).toContainText("WIKI_DB_PASSWORD");
  await expect(card(page, "Review")).not.toContainText("wiki.example.com");
});

test("an install that fails says why, and the next try works", async ({
  page,
  isMobile,
}) => {
  test.setTimeout(60_000);
  // The sample fails once for an app with this name, on each machine.
  const machineId = isMobile ? "cloud-server" : "home-server";
  await logIn(page, "/install/uptime-kuma?name=stuck");
  await page.getByLabel("Machine").selectOption(machineId);
  await expect(text(page, "Name")).toHaveValue("stuck");
  await text(page, "Address").fill(`stuck.${machineId}.example.com`);
  await button(page, "Review install").click();
  await button(page, "Install Uptime Kuma").click();
  const state = card(page, "State");
  await expect(state).toContainText("couldn't be downloaded", {
    timeout: 20_000,
  });
  await expect(state).toContainText("Install not finished");
  await page.getByRole("link", { name: "Apps", exact: true }).first().click();
  const row = card(page, "Unfinished installs")
    .getByRole("listitem")
    .filter({ hasText: "Stuck" })
    .filter({ hasText: isMobile ? "Cloud server" : "Home server" });
  await row.getByRole("link", { name: "Continue install of Stuck" }).click();
  await button(page, "Try again").click();
  await expect(button(page, "Try again")).toBeHidden();
  await expect(button(page, "Stop app")).toBeVisible({ timeout: 30_000 });
  await expect(state.getByRole("status")).toContainText(/installed in/, {
    timeout: 15_000,
  });
});

test("the examples of kept and unfinished apps lead on", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, "It would meet the one on the desktop.");
  test.setTimeout(60_000);
  await logIn(page, "/apps");
  await card(page, "Kept data").getByRole("link", { name: "Recipes" }).click();
  await page.getByRole("link", { name: "Install again" }).click();
  await expect(title(page, "Install Mealie")).toBeVisible();
  await expect(text(page, "Name")).toHaveValue("recipes");
  await button(page, "Review install").click();
  await expect(card(page, "Review")).toContainText("This uses the kept data.");
  await page.goto("/apps/home-server/recipes");
  await button(page, "Delete data").click();
  const question = page.getByRole("alertdialog", { name: /of Recipes\?$/ });
  await question.getByRole("button", { name: "Delete data" }).click();
  await expect(question).toBeHidden();
  await expect(title(page, "Recipes")).toBeVisible();
  await expect(page.getByText("Recipes was removed")).toBeVisible({
    timeout: 20_000,
  });
  await page.goto("/apps");
  await page
    .getByRole("link", { name: "Continue install of Linkding" })
    .click();
  await button(page, "Try again").click();
  await expect(button(page, "Stop app")).toBeVisible({ timeout: 30_000 });
});

test("an install that stopped shows the steps of the next try", async ({
  page,
}) => {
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
  await button(page, "Remove app").click();
  const question = page.getByRole("alertdialog", { name: "Remove Jellyfin?" });
  await question.getByRole("button", { name: "Remove app" }).click();
  await expect(question).toBeHidden();
  await button(page, "Remove app").click();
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
    name: "Delete the data of Jellyfin?",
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
    installs: [
      install({
        state: "kept",
        dataBytes: 3.2e9,
        template: "vaultwarden",
      }),
    ],
  });
  await expect(card(page, "Unfinished installs")).toHaveCount(0);
  await expect(card(page, "Kept data")).toContainText("Home server · 3.2 GB");
  await button(page, "Delete data of Jellyfin").click();
  const question = page.getByRole("alertdialog", {
    name: "Delete the data of Jellyfin?",
  });
  await expect(question).toContainText("This deletes 3.2 GB.");
  await question.getByRole("button", { name: "Delete data" }).click();
  await expect(question).toBeHidden();
  expect(removed).toEqual([{ id: appId, seen: "removal-1", deleteData: true }]);

  await card(page, "Kept data").getByRole("link", { name: "Jellyfin" }).click();
  await expect(card(page, "State")).toContainText("Removed, data kept");
  await page.getByRole("link", { name: "Install again" }).click();
  await expect(title(page, "Install Vaultwarden")).toBeVisible();
  // The name leads to the data, whatever the app is called in the catalog.
  await expect(text(page, "Name")).toHaveValue("jellyfin");
});

test("an entry whose data can't be deleted can leave the list", async ({
  page,
}) => {
  const forget = "The folder /srv/apps/jellyfin stays.";
  const stuck: Removal = {
    ...removal,
    files: [],
    data: { keptBecause: "Wiki uses the same folder." },
    forget,
  };
  await answer(
    page,
    "/api/apps/removal",
    { body: stuck },
    { body: stuck },
    // It could be deleted, but the last try failed.
    { body: { ...stuck, data: removal.data } },
  );
  const forgotten = await answer(page, "/api/install/forget", { body: {} });
  const kept = install({ state: "kept" });
  const tell = await open(page, "/apps", { installs: [kept] });
  const question = page.getByRole("alertdialog", {
    name: "Remove Jellyfin from the list?",
  });
  await button(page, "Delete data of Jellyfin").click();
  await expect(question).toContainText("Wiki uses the same folder.");
  await expect(question).toContainText("/srv/apps/jellyfin stays.");
  await question.getByRole("button", { name: "Remove from list" }).click();
  await expect(question).toBeHidden();
  await expect(page.getByText("Jellyfin removed from the list")).toBeVisible();
  expect(forgotten).toEqual([{ id: appId }]);

  // An unfinished install has the same way out on its page, and leads back to the list.
  await tell({ installs: [install({ state: "unfinished" })] });
  await page
    .getByRole("link", { name: "Continue install of Jellyfin" })
    .click();
  await button(page, "Remove app").click();
  await question.getByRole("button", { name: "Remove from list" }).click();
  await expect(title(page, "Apps")).toBeVisible();
  expect(forgotten).toHaveLength(2);

  await tell({ installs: [install({ state: "removing" })] });
  await page.getByRole("link", { name: "Continue removing Jellyfin" }).click();
  await button(page, "Continue removing").click();
  await page
    .getByRole("alertdialog", { name: "Delete the data of Jellyfin?" })
    .getByRole("button", { name: "Remove from list instead" })
    .click();
  await expect(question).toContainText(forget);
  await question.getByRole("button", { name: "Remove from list" }).click();
  await expect(title(page, "Apps")).toBeVisible();
  expect(forgotten).toHaveLength(3);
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
  await expect(page.getByLabel("Time zone")).toHaveValue(
    await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone),
  );
  await fillJellyfin(page);
  await expectNoSidewaysScrolling(page);
  await button(page, "Review install").click();
  await button(page, "Show file home/jellyfin/compose.yaml").click();
  await button(page, "Show file komodo/stacks.toml").click();
  await expect(card(page, "Files in Git")).toContainText(
    'Added: name = "jellyfin"',
  );
  await expectNoSidewaysScrolling(page);
});
