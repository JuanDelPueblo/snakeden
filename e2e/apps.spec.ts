import type { App, Connection, Machine } from "../src/core/types.ts";
import { expect, logIn, speakForDen, test, title } from "./app.ts";

test("a part is found by its own name and leads to its app", async ({
  page,
}) => {
  await logIn(page, "/apps");
  await page.getByRole("textbox", { name: "Filter apps" }).fill("sonarr");
  await expect(page.getByText("1 of 16 apps")).toBeVisible();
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
  await expect(page.getByText("1 of 16 apps")).toBeVisible();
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
  id: "komodo",
  name: "Apps",
  state: "failed",
  answeredAt: "2026-01-01T00:00:00Z",
  problem: "Komodo doesn't answer. Check that it's running.",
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
  await expect(page.getByText(/^Komodo doesn't answer.+This is/)).toBeVisible();
  await page.getByRole("link", { name: "Grafana" }).click();
  await expect(page.getByText("Was running").first()).toBeVisible();
  await expect(page.getByText(/^Komodo doesn't answer.+This is/)).toBeVisible();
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
    ["/automations", "Run Test the backup"],
    ["/config", "Check for changes"],
  ] as const) {
    await page.evaluate((to) => history.pushState(null, "", to), path);
    await expect(page.getByRole("button", { name: action })).toBeDisabled();
  }
});
