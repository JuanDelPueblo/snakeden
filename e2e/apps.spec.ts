import type {
  App,
  AppUpdate,
  Connection,
  DenState,
  Machine,
  Operation,
} from "../src/core/types.ts";
import { expect, logIn, speakForDen, test, title } from "./app.ts";

test("the update label fits inside its button on a narrow screen", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await logIn(page, "/apps");
  const check = page.getByRole("button", { name: "Check for updates" });
  await expect(check).toBeVisible();
  const fits = await check.evaluate(async (button) => {
    await document.fonts.ready;
    const box = button.getBoundingClientRect();
    const label = document.createRange();
    label.selectNodeContents(button);
    const content = label.getBoundingClientRect();
    return (
      content.left >= box.left &&
      content.right <= box.right &&
      content.top >= box.top &&
      content.bottom <= box.bottom
    );
  });
  expect(fits).toBe(true);
});

test("a part is found by its own name and leads to its app", async ({
  page,
}) => {
  await logIn(page, "/apps");
  await page.getByRole("textbox", { name: "Filter apps" }).fill("sonarr");
  await expect(page.getByText(/^1 of \d+ apps$/)).toBeVisible();
  await page.getByRole("link", { name: "Media" }).click();
  await expect(title(page, "Media")).toBeVisible();
  await expect(page.getByRole("link", { name: "Sonarr" })).toHaveAttribute(
    "href",
    "https://sonarr.example.com",
  );

  await page.goBack();
  await expect(page.getByRole("textbox", { name: "Filter apps" })).toHaveValue(
    "sonarr",
  );
  await expect(page.getByText(/^1 of \d+ apps$/)).toBeVisible();
});

test("the list can be narrowed to a machine and to trouble", async ({
  page,
}) => {
  await logIn(page, "/apps");
  await page.getByRole("button", { name: "Needs attention" }).click();
  await expect(page.getByRole("link", { name: "Paperless-ngx" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Grafana" })).toBeHidden();
  await page.getByRole("button", { name: "Machine: all" }).click();
  await page.getByRole("menuitemradio", { name: "Cloud server" }).click();
  await expect(page.getByText("No apps match")).toBeVisible();
  await page.getByRole("button", { name: "Show all apps" }).click();
  await expect(page.getByRole("link", { name: "Grafana" })).toBeVisible();
});

test("two apps update one after the other without waiting", async ({
  page,
  isMobile,
}) => {
  // The desktop and the phone run at the same time and share one den.
  const names = isMobile ? ["Vaultwarden", "Media"] : ["Jellyfin", "Nextcloud"];
  await logIn(page, "/apps?show=updates");
  const rows = names.map((name) =>
    page.getByRole("listitem").filter({ hasText: name }),
  );
  if (!isMobile) await expect(rows[0]!).toContainText("10.11.4");
  for (const [index, name] of names.entries()) {
    await rows[index]!.getByRole("button", { name: `Update ${name}` }).click();
    await page
      .getByRole("alertdialog", { name: `Update ${name}?` })
      .getByRole("button", { name: "Update app" })
      .click();
  }
  for (const row of rows) await expect(row).toContainText("Updating");
  for (const [index, name] of names.entries()) {
    await expect(
      rows[index]!.getByRole("button", { name: `Update ${name}` }),
    ).toBeHidden({ timeout: 15_000 });
    // It stays where it was, or the next one would jump under the finger.
    await expect(rows[index]!).toBeVisible();
  }
});

test("somebody asks for new versions and hears how many there are", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/apps");
  await page.getByRole("button", { name: "Check for updates" }).click();
  await expect(
    page.getByText(/^(\d+ apps have updates|1 app has an update)$/),
  ).toBeVisible();

  await page.route("**/api/apps/check-updates", (route) =>
    route.fulfill({ json: { count: 0 } }),
  );
  await page.getByRole("button", { name: "Check for updates" }).click();
  await expect(page.getByText("Every app is up to date")).toBeVisible();

  const problem = "The registry doesn't have wiki, or it's private.";
  const wiki: App = {
    ...{ id: "home-server/wiki", machineId: "home-server", name: "Wiki" },
    ...{ state: "running", services: [], links: [], actions: ["restart"] },
    ...{ updateAvailable: false, versionsProblem: problem },
  };
  await say("/api/events", "state", { apps: [wiki] });
  await page.getByRole("link", { name: "Wiki" }).click();
  await expect(page.getByText("Couldn't check for new versions")).toBeVisible();
  await expect(page.getByText(problem)).toBeVisible();
});

test("a new version shows its number, its notes and what keeps it out", async ({
  page,
}) => {
  await logIn(page, "/apps?show=updates");
  const row = page.getByRole("listitem").filter({ hasText: "Miniflux" });
  await expect(row).toContainText("2.2.16");
  await expect(row).toContainText("This version also changes other apps");
  await expect(row).toContainText("Update on hold");
  await row.getByRole("link", { name: "Miniflux" }).click();
  await expect(
    page.getByText("This version also changes other apps"),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: /^Open on github.com/ }),
  ).toHaveAttribute("href", /\/miniflux\/releases\/tag\/2\.2\.16$/);

  // The app's own update still works, and says that it's the other one.
  await page.getByRole("button", { name: "Apply version from Git" }).click();
  const question = page.getByRole("alertdialog", { name: "Update Miniflux?" });
  await expect(
    question.getByRole("button", { name: "Apply version from Git" }),
  ).toBeVisible();
  await expect(question).toContainText(
    "Installs the version that Git has now. 2.2.16 stays on hold.",
  );
  await question.getByRole("button", { name: "Cancel" }).click();
});

test("release notes are text, and a try that got stuck says where it stands", async ({
  page,
}) => {
  const say = await speakForDen(page);
  const update: AppUpdate = {
    id: "example/homelab#7",
    commit: "abc",
    url: "https://github.com/example/homelab/pull/7",
    changes: [{ service: "app", from: "1.9", to: "2.0" }],
    major: true,
    hasNotes: true,
  };
  const app: App = {
    id: "home-server/wiki",
    machineId: "home-server",
    name: "Wiki",
    state: "running",
    services: [{ name: "app", image: "wiki:1.9", state: "running" }],
    links: [],
    updateAvailable: true,
    updates: [update],
    actions: ["restart", "update"],
  };
  let notes = "New <img src=x onerror=alert(1)>\n\n- A";
  await page.route("**/api/apps/notes?*", (route) =>
    route.fulfill({ json: { notes } }),
  );
  const bodies: unknown[] = [];
  await page.route("**/api/apps/action", (route) => {
    bodies.push(route.request().postDataJSON());
    return route.fulfill({ status: 409, json: { problem: "Not now." } });
  });
  await logIn(page, "/apps/home-server/wiki");
  await say("/api/events", "state", { apps: [app] });
  await expect(page.getByText("Major version")).toBeVisible();
  await page.getByRole("button", { name: "Show release notes" }).click();
  await expect(
    page.getByText("New <img src=x onerror=alert(1)>"),
  ).toBeVisible();

  // A newer version takes its place while the notes are open.
  notes = "New in 2.1";
  update.commit = "def";
  update.changes[0]!.to = "2.1";
  await say("/api/events", "state", { apps: [app] });
  await expect(page.getByText("New in 2.1")).toBeVisible();

  await page.getByRole("button", { name: "Update app" }).click();
  const question = page.getByRole("alertdialog", { name: "Update Wiki?" });
  await expect(question).toContainText("From 1.9 to 2.1.");
  await expect(question).toContainText("major version");
  await question.getByRole("button", { name: "Update app" }).click();
  await expect(question.getByRole("alert")).toContainText("Not now.");
  expect(bodies).toEqual([
    {
      id: app.id,
      action: "update",
      update: { id: update.id, commit: update.commit },
    },
  ]);
  await question.getByRole("button", { name: "Cancel" }).click();
  await expect(question).toBeHidden();

  await say("/api/events", "state", {
    apps: [{ ...app, updates: [{ ...update, accepted: true }] }],
  });
  await expect(page.getByText("Update unfinished")).toBeVisible();
  await expect(page.getByText(waits)).toBeVisible();
  await expect(page.getByRole("button", { name: "Update app" })).toBeEnabled();
});

const waits =
  "Wiki isn't using this version yet. Select Update app to install it.";

test("an update that runs isn't called unfinished, also across a restart of the den", async ({
  page,
}) => {
  const say = await speakForDen(page);
  const app: App = {
    id: "home-server/wiki",
    machineId: "home-server",
    name: "Wiki",
    state: "running",
    services: [{ name: "app", image: "wiki:1.9", state: "running" }],
    links: [],
    updateAvailable: true,
    updates: [
      {
        id: "example/homelab#7",
        commit: "abc",
        url: "https://github.com/example/homelab/pull/7",
        changes: [{ service: "app", from: "1.9", to: "2.0" }],
        major: false,
        hasNotes: false,
        // Git has it from the first steps of the update on.
        accepted: true,
      },
    ],
    actions: ["restart", "update"],
  };
  const running: Operation = {
    id: "01",
    action: "update",
    title: "Update Wiki to 2.0",
    target: { kind: "app", id: app.id, name: app.name },
    status: "running",
    startedAt: new Date().toISOString(),
    steps: [
      { title: "Waiting until the new version arrives", status: "running" },
    ],
  };
  await logIn(page, "/apps/home-server/wiki");
  await say("/api/events", "state", { apps: [app], operations: [running] });
  const versions = page.getByRole("region", { name: "New version" });
  await expect(versions).toContainText("2.0");
  await expect(
    page.getByText("Waiting until the new version arrives"),
  ).toBeVisible();
  const expectNoWarning = async () => {
    await expect(page.getByText(waits)).toHaveCount(0);
    await expect(page.getByText("Update unfinished")).toHaveCount(0);
  };
  await expectNoWarning();

  // The den restarts, and the next one doesn't know the change anymore while the machine still works.
  await say("/api/events", "error");
  // By now the page has opened the next stream.
  await expect(page.getByText("Not connected.")).toBeVisible();
  await expectNoWarning();
  await say("/api/events", "state", {
    apps: [{ ...app, isBusy: true }],
    operations: [],
  });
  await expect(page.getByRole("button", { name: "Update app" })).toBeVisible();
  await expectNoWarning();

  // Now nothing is being installed, and the version still waits.
  await say("/api/events", "state", { apps: [app] });
  await expect(page.getByText(waits)).toBeVisible();
});

test("other changes in Git show before an update that installs them", async ({
  page,
}) => {
  const say = await speakForDen(page);
  const bodies: unknown[] = [];
  await page.route("**/api/apps/action", (route) => {
    bodies.push(route.request().postDataJSON());
    return route.fulfill({ status: 409, json: { problem: "Not now." } });
  });
  const address = "https://github.com/example/homelab/blob/main/wiki";
  const app: App = {
    id: "home-server/wiki",
    machineId: "home-server",
    name: "Wiki",
    state: "running",
    services: [{ name: "app", image: "wiki:1.9", state: "running" }],
    links: [],
    updateAvailable: true,
    updates: [
      {
        id: "example/homelab#7",
        commit: "abc",
        url: "https://github.com/example/homelab/pull/7",
        changes: [{ service: "app", from: "1.9", to: "1.10" }],
        major: false,
        hasNotes: false,
      },
    ],
    otherChanges: {
      id: "memory",
      files: [
        {
          path: "wiki/compose.yaml",
          url: `${address}/compose.yaml`,
          diff: "@@ -7,1 +7,1 @@\n-      MEMORY: 512M\n+      MEMORY: 1024M",
        },
        // Too long to read here, so it has only its address.
        { path: "wiki/words.txt", url: `${address}/words.txt` },
      ],
    },
    actions: ["restart", "update"],
  };
  await logIn(page, "/apps/home-server/wiki");
  await say("/api/events", "state", { apps: [app] });
  const sentence =
    "Git also has other changes for this app. They'll be installed too.";
  await expect(page.getByText(sentence)).toBeVisible();
  await expect(
    page.getByRole("link", { name: /^Open words.txt on github.com/ }),
  ).toHaveAttribute("href", `${address}/words.txt`);
  await page.getByRole("button", { name: "Show other changes" }).click();
  await expect(page.getByText("MEMORY: 1024M")).toBeVisible();

  await page.getByRole("button", { name: "Update app" }).click();
  const question = page.getByRole("alertdialog", { name: "Update Wiki?" });
  await expect(question).toContainText(sentence);
  await question.getByRole("button", { name: "Update app" }).click();
  await expect(question.getByRole("alert")).toContainText("Not now.");
  expect(bodies).toMatchObject([{ otherChanges: "memory" }]);
});

test("starting an app asks first when that installs changes from Git", async ({
  page,
}) => {
  const say = await speakForDen(page);
  const bodies: unknown[] = [];
  await page.route("**/api/apps/action", (route) => {
    bodies.push(route.request().postDataJSON());
    return route.fulfill({ status: 409, json: { problem: "Not now." } });
  });
  const app: App = {
    id: "home-server/wiki",
    machineId: "home-server",
    name: "Wiki",
    state: "stopped",
    services: [{ name: "app", image: "wiki:1.9", state: "stopped" }],
    links: [],
    updateAvailable: false,
    settingsInGit: { otherChanges: { id: "memory", files: [] } },
    startInstalls: true,
    actions: ["start"],
  };
  await logIn(page, "/apps/home-server/wiki");
  await say("/api/events", "state", { apps: [app] });
  await page.getByRole("button", { name: "Start app" }).click();
  const question = page.getByRole("alertdialog", { name: "Start Wiki?" });
  await expect(question).toContainText("Git has changes for this app.");
  await question.getByRole("button", { name: "Start app" }).click();
  await expect(question.getByRole("alert")).toContainText("Not now.");
  expect(bodies).toEqual([
    { id: app.id, action: "start", otherChanges: "memory" },
  ]);
});

test("the question before stopping names the parts, and a refusal is explained there", async ({
  page,
}) => {
  await page.route("**/api/apps/action", (route) =>
    route.fulfill({
      status: 409,
      json: {
        problem: '"Update Media" is still running. Try again when it\'s done.',
      },
    }),
  );
  await logIn(page, "/apps/home-server/media");
  await page.getByRole("button", { name: "Stop app" }).click();
  const question = page.getByRole("alertdialog", { name: "Stop Media?" });
  await expect(question).toContainText(/Sonarr.* stop too\./);
  await question.getByRole("button", { name: "Stop app" }).click();
  await expect(question.getByRole("alert")).toContainText("is still running");
  await question.getByRole("button", { name: "Cancel" }).click();
  await expect(question).toBeHidden();
});

test("starting asks nothing", async ({ page }) => {
  const bodies: unknown[] = [];
  await page.route("**/api/apps/action", (route) => {
    bodies.push(route.request().postDataJSON());
    return route.fulfill({ status: 502, json: { problem: "Not now." } });
  });
  await logIn(page, "/apps/home-server/mealie");
  await page.getByRole("button", { name: "Start app" }).click();
  await expect(page.getByText("Not now.")).toBeVisible();
  expect(bodies).toEqual([{ id: "home-server/mealie", action: "start" }]);
});

test("a machine that is offline explains why nothing can be done", async ({
  page,
}) => {
  await logIn(page, "/apps/workshop-server/octoprint");
  await expect(page.getByText("Workshop server is offline")).toBeVisible();
  await expect(page.getByRole("button", { name: /app$/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Show logs" }).click();
  await expect(page.getByRole("alert")).toContainText("can't be loaded");
  await expect(page.getByRole("button", { name: "Try again" })).toBeVisible();
});

test("an app that disappears says so, and its logs close", async ({ page }) => {
  const say = await speakForDen(page);
  await logIn(page, "/apps/home-server/grafana");
  await page.getByRole("button", { name: "Show logs" }).click();
  await expect(page.getByRole("region", { name: "Log lines" })).toBeVisible();
  await say("/api/events", "state", { apps: [] });
  await expect(title(page, "Grafana is gone")).toBeVisible();
  await expect(page.getByRole("region", { name: "Log lines" })).toBeHidden();
  await page.getByRole("link", { name: "Go to Apps" }).click();
  await expect(page.getByText("No apps yet")).toBeVisible();
});

test("long names and many apps don't make the pages scroll sideways", async ({
  page,
  isMobile,
}) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 640 });
  const say = await speakForDen(page);
  const name = "NameWithoutAnySpaces".repeat(6);
  const machine: Machine = {
    id: "home-server",
    name: `The old computer ${name}`,
    online: true,
    capabilities: ["apps"],
  };
  const apps = Array.from({ length: 60 }, (_, index): App => ({
    id: `home-server/app-${index}`,
    machineId: machine.id,
    name: `${name} ${index}`,
    description: name,
    state: index % 2 ? "partial" : "running",
    services: [name, `${name}2`].map((service) => ({
      name: service,
      image: `example.com/${name}:${name}`,
      state: "running",
    })),
    links: ["Open", name, `${name}2`].map((label) => ({
      label,
      url: `https://example.com/${label}`,
    })),
    updateAvailable: true,
    updates: [
      {
        id: `example/homelab#${index}`,
        commit: "abc",
        url: "https://github.com/example/homelab/pull/1",
        changes: [{ service: name, from: name, to: `${name}2` }],
        major: true,
        hasNotes: true,
        problem: name,
      },
    ],
    actions: ["start", "restart", "stop", "update"],
  }));
  await logIn(page, "/apps");
  await say("/api/events", "state", { apps, machines: [machine] });
  const extra = () =>
    page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  await expect(page.getByText("60 apps")).toBeVisible();
  expect(await extra()).toBeLessThanOrEqual(0);
  await page.getByRole("link", { name }).nth(1).click();
  await expect(page.getByRole("heading", { name: "Services" })).toBeVisible();
  expect(await extra()).toBeLessThanOrEqual(0);
});

const down: Connection = {
  id: "sample-apps",
  name: "Apps",
  state: "failed",
  answeredAt: "2026-01-01T00:00:00Z",
  problem: "SnakeDen's program doesn't answer. Check that it's running.",
};

test("nothing claims to be empty when it couldn't be loaded", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/apps/home-server/jellyfin");
  await say("/api/events", "state", {
    connections: [down],
    apps: [],
    bookmarks: [],
    automations: [],
    configSources: [],
  });
  const main = page.getByRole("main");
  await expect(main).toContainText(down.problem!);
  await expect(main.getByText("not found")).toHaveCount(0);
  for (const [path, empty] of [
    ["/apps", "No apps yet"],
    ["/automations", "No automations"],
    ["/config", "No config from Git"],
    ["/", "No apps yet"],
    ["/machines/home-server", "No apps on this machine"],
  ] as const) {
    await page.evaluate((to) => history.pushState(null, "", to), path);
    await expect(main.getByText("Couldn't load").last(), path).toBeVisible();
    await expect(
      main.getByText(down.problem!).filter({ visible: true }).first(),
      path,
    ).toBeVisible();
    await expect(main.getByText(empty), path).toHaveCount(0);
  }
});

test("the last known state of apps isn't passed off as new", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/apps");
  await expect(page.getByRole("link", { name: "Grafana" })).toBeVisible();
  await say("/api/events", "state", { connections: [down] });
  await expect(
    page.getByText(/^SnakeDen's program doesn't answer.+Last seen/),
  ).toBeVisible();
  const row = page.getByRole("listitem").filter({ hasText: "Grafana" });
  await expect(
    row.getByText("Was running").filter({ visible: true }),
  ).toBeVisible();
  await expect(row.getByRole("img", { name: "Running" })).toHaveCount(0);
  await page.getByRole("link", { name: "Grafana" }).click();
  await expect(page.getByText("Was running").first()).toBeVisible();
  await expect(
    page.getByText(/^SnakeDen's program doesn't answer.+Last seen/),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Restart app" }),
  ).toBeDisabled();
  await expect(page.getByRole("button", { name: "Show logs" })).toBeEnabled();
  await page.goBack();
  await page.getByRole("button", { name: "More for Grafana" }).click();
  await expect(
    page.getByRole("menuitem", { name: "Restart app" }),
  ).toBeDisabled();
  await page.keyboard.press("Escape");
  for (const [path, action] of [
    ["/automations", "Run now: Copy the database in Vaultwarden"],
    ["/config", "Check for changes in Git for Home server"],
  ] as const) {
    await page.evaluate((to) => history.pushState(null, "", to), path);
    await expect(page.getByRole("button", { name: action })).toBeDisabled();
  }
  // Home and the search say it in the same way.
  await page.evaluate(() => history.pushState(null, "", "/"));
  const main = page.getByRole("main");
  await expect(main.getByText("Was unhealthy").first()).toBeAttached();
  await expect(main.getByText("Unhealthy", { exact: true })).toHaveCount(0);
  await page
    .getByRole("button", { name: /^Search/ })
    .first()
    .click();
  await page.getByPlaceholder("Search apps").fill("paperless");
  await expect(
    page.getByRole("option", { name: /Paperless-ngx.*Was unhealthy/ }).first(),
  ).toBeVisible();
});

test("an app whose state can't be read isn't called unchangeable", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/apps/home-server/jellyfin");
  const app: App = {
    id: "home-server/jellyfin",
    machineId: "home-server",
    name: "Jellyfin",
    state: "unknown",
    services: [],
    links: [],
    updateAvailable: false,
    actions: [],
  };
  // Another test may be changing the real one right now.
  await say("/api/events", "state", { apps: [app], operations: [] });
  await expect(
    page.getByText("The state of Jellyfin couldn't be loaded"),
  ).toBeVisible();
  const permanent = page.getByText("This app can't be changed from here.");
  await expect(permanent).toHaveCount(0);
  await say("/api/events", "state", { apps: [{ ...app, state: "running" }] });
  await expect(permanent).toBeVisible();
});

test("a button for new settings says so, and there is only one", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/apps/home-server/jellyfin");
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
        id: "settings",
        commit: "a",
        url: "https://example.com",
        changes: [],
        major: false,
        hasNotes: false,
        accepted: true,
        settings: true,
      },
    ],
    actions: ["restart", "update"],
  };
  // Another test may be changing the real one right now.
  await say("/api/events", "state", { apps: [app], operations: [] });
  await expect(
    page.getByRole("button", { name: "Use new settings" }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Restart app" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Update app" })).toHaveCount(0);

  // An app that offers nothing else can still be changed.
  await say("/api/events", "state", {
    apps: [{ ...app, actions: ["update"] }],
  });
  await expect(page.getByRole("button", { name: "Restart app" })).toHaveCount(
    0,
  );
  await expect(
    page.getByText("This app can't be changed from here."),
  ).toHaveCount(0);
  await say("/api/events", "state", { apps: [app] });

  await page.evaluate(() => history.pushState(null, "", "/apps"));
  await page.getByRole("button", { name: "More for Jellyfin" }).click();
  await expect(
    page.getByRole("menuitem", { name: "Use new settings" }),
  ).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Update app" })).toHaveCount(
    0,
  );
  await page.keyboard.press("Escape");
  await page
    .getByRole("button", { name: "Use the new settings of Jellyfin" })
    .click();
  await expect(
    page.getByRole("alertdialog", {
      name: "Restart Jellyfin with its new settings?",
    }),
  ).toBeVisible();
});

test("pictures come back with the connection", async ({ page, context }) => {
  let isUp = false;
  await page.route(
    ({ hostname }) => hostname !== "localhost",
    (route) =>
      isUp
        ? route.fulfill({
            contentType: "image/svg+xml",
            headers: { "Access-Control-Allow-Origin": "*" },
            body: '<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>',
          })
        : route.abort(),
  );
  await logIn(page, "/apps");
  const row = page.getByRole("listitem").filter({ hasText: "Grafana" });
  const fallback = row.locator("[data-initial]");
  await expect(fallback).toBeVisible();
  expect(
    await fallback.evaluate(
      (element) => getComputedStyle(element, "::before").content,
    ),
  ).toBe('"G"');
  isUp = true;
  await context.setOffline(true);
  await expect(page.getByText("Not connected.")).toBeVisible();
  await context.setOffline(false);
  await expect(row.locator("img")).toBeVisible();
});

test("only the rows with news are drawn again", async ({ page }) => {
  const say = await speakForDen(page);
  const machine: Machine = {
    id: "home-server",
    name: "Home server",
    online: true,
    capabilities: ["apps"],
  };
  const apps = ["Grafana", "Jellyfin", "Wiki"].map((name): App => ({
    id: `home-server/${name.toLowerCase()}`,
    machineId: machine.id,
    name,
    state: "running",
    services: [],
    links: [],
    updateAvailable: false,
    actions: ["restart", "stop"],
  }));
  const connection: Connection = {
    id: "sample-apps",
    name: "Apps",
    state: "connected",
    answeredAt: "2026-01-01T00:00:00Z",
  };
  const operation: Operation = {
    id: "1",
    action: "restart",
    title: "Restart Jellyfin",
    target: { kind: "app", id: "home-server/jellyfin", name: "Jellyfin" },
    status: "running",
    steps: [],
    startedAt: "2026-01-01T00:00:00Z",
  };
  await logIn(page, "/apps");
  const tell = (state: Partial<DenState>) => say("/api/events", "state", state);
  await tell({
    apps,
    machines: [machine],
    connections: [connection],
    operations: [],
  });
  const list = page.getByRole("list", { name: "Apps", exact: true });
  await expect(list.getByRole("listitem")).toHaveCount(3);

  /** The rows that React drew again since the last call. It gives their elements new props then. */
  const redrawn = () =>
    list.evaluate(async (element) => {
      await new Promise((done) =>
        requestAnimationFrame(() => setTimeout(done)),
      );
      type Row = Element & { drawnWith?: unknown } & Record<string, unknown>;
      return ([...element.children] as Row[])
        .filter((row) => {
          const key = Object.keys(row).find((one) =>
            one.startsWith("__reactProps$"),
          )!;
          const isNew = row.drawnWith !== row[key];
          row.drawnWith = row[key];
          return isNew;
        })
        .map((row) => row.querySelector("a")?.textContent);
    });
  expect(await redrawn()).toHaveLength(3);
  await say("/api/events", "heartbeat");
  expect(await redrawn(), "after a heartbeat").toEqual([]);
  await tell({
    loads: [
      {
        ...{ machineId: machine.id, threads: 4, cores: 0.2, vms: [] },
        apps: [{ id: apps[0]!.id, cores: 0.1, memoryBytes: 1e8 }],
      },
    ],
    connections: [{ ...connection, answeredAt: "2026-01-01T00:00:10Z" }],
  });
  expect(await redrawn(), "after new statistics").toEqual([]);
  // The list below the field follows later, and a space finds nothing new.
  await page.getByRole("textbox", { name: "Filter apps" }).fill(" ");
  expect(await redrawn(), "after typing").toEqual([]);
  await tell({ operations: [operation] });
  expect(await redrawn()).toEqual(["Jellyfin"]);
  await tell({
    apps: apps.map((app, n) => (n === 2 ? { ...app, state: "stopped" } : app)),
  });
  expect(await redrawn()).toEqual(["Wiki"]);
  await tell({ machines: [{ ...machine, online: false }] });
  expect(await redrawn()).toHaveLength(3);
});

test("a long list opens before all of it is drawn, and Back finds the place in it", async ({
  page,
}) => {
  const apps = Array.from({ length: 200 }, (_, n): App => ({
    id: `home-server/app-${n}`,
    machineId: "home-server",
    name: `App ${n}`,
    state: "running",
    services: [],
    links: [],
    updateAvailable: false,
    actions: ["restart", "stop"],
  }));
  const say = await speakForDen(page);
  await logIn(page, "/settings");
  await say("/api/events", "state", { apps });
  await page.evaluate(() => {
    const seen: number[] = [];
    Object.assign(globalThis, { seen });
    new MutationObserver(() => {
      const rows = document.querySelectorAll('[aria-label="Apps"] > li').length;
      if (rows > 0) seen.push(rows);
    }).observe(document.body, { childList: true, subtree: true });
  });
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "Apps" })
    .click();
  const list = page.getByRole("list", { name: "Apps", exact: true });
  await expect(list.getByRole("listitem")).toHaveCount(200);
  const seen = await page.evaluate(
    () => (globalThis as unknown as { seen: number[] }).seen,
  );
  expect(seen[0]).toBeLessThan(50);

  const last = page.getByRole("link", { name: "App 150" });
  await last.click();
  await expect(title(page, "App 150")).toBeVisible();
  await page.goBack();
  await expect(last).toBeInViewport();
});
