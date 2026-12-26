import type { App, Operation } from "../src/core/types.ts";
import type { AppSettings } from "../src/features/apps/settings-api.ts";
import { expect, logIn, speakForDen, test, title } from "./app.ts";

/** Both sizes share one pretend homelab, so each has an app of its own. */
const own = (isMobile: boolean) =>
  isMobile
    ? { name: "Linkding", path: "/apps/cloud-server/linkding" }
    : { name: "Homebox", path: "/apps/home-server/homebox" };

test("an app goes back to an earlier state, and that can be undone too", async ({
  page,
  isMobile,
}) => {
  const { name, path } = own(isMobile);
  const machineName = isMobile ? "Cloud server" : "Home server";
  await logIn(page, path);
  await expect(title(page, name)).toBeVisible();
  const goBack = page.getByRole("button", { name: /^Go back to / });
  await expect(goBack).toHaveCount(2);
  const labels = await goBack.evaluateAll((buttons) =>
    buttons.map((button) => button.getAttribute("aria-label")),
  );
  expect(labels[0]).not.toBe(labels[1]);
  for (const label of labels) {
    expect(label).toMatch(
      new RegExp(`^Go back to version .+ on ${machineName}, before an update$`),
    );
  }
  await goBack.first().click();
  const question = page.getByRole("alertdialog", {
    name: new RegExp(`^Take ${name} back to `),
  });
  await expect(question).toContainText(
    new RegExp(`^Take ${name} back to version .+ from .+\\?`),
  );
  await expect(question).toContainText("Restore version");
  await expect(question).toContainText(
    `on ${machineName}, saved before an update.`,
  );
  await expect(question).toContainText("Newer data will be replaced.");
  await expect(question).toContainText("You can undo this in Earlier states.");
  await question.getByRole("button", { name: "Cancel" }).click();
  await expect(question).toBeHidden();

  await goBack.first().click();
  await question.getByRole("button", { name: "Go back" }).click();
  await expect(question).toBeHidden();
  const earlier = page.getByRole("region", { name: "Earlier states" });
  await expect(earlier.getByRole("status")).toContainText("Going back");
  await expect(goBack.first()).toBeDisabled();
  await expect(
    page.getByText("Installing the version from that"),
  ).toBeVisible();
  const result = page.getByRole("region", { name: "Earlier state result" });
  await expect(result).toBeVisible({ timeout: 15_000 });
  await expect(result).toContainText("Went back to an earlier state");
  await expect(result).toContainText("Restored from the saved state.");
  await expect(page.locator("[data-app-result]")).toBeFocused();
  await expect(result).toBeInViewport();
  await expect(goBack).toHaveCount(3, { timeout: 15_000 });
  await expect(page.getByText("before going back")).toBeVisible();
});

function failedUpdateScenario(isMobile: boolean, recovered: boolean) {
  const { name, path } = own(isMobile);
  const id = path.slice("/apps/".length);
  const machineId = id.split("/")[0]!;
  const now = new Date().toISOString();
  const app: App = {
    id,
    machineId,
    name,
    state: "running",
    services: [{ name: "app", image: "example/app:10.11.4", state: "running" }],
    links: [{ label: "Open app", url: "https://example.com" }],
    updateAvailable: true,
    actions: ["restart", "update"],
    updates: [
      {
        id: "example/update",
        commit: "abc",
        url: "https://example.com/notes",
        changes: [{ service: "app", from: "10.11.4", to: "10.11.5" }],
        major: false,
        hasNotes: false,
        failedBefore: true,
      },
    ],
    installed: "installed-1",
  };
  const running: Operation = {
    id: `failed-update-${isMobile ? "phone" : "desktop"}`,
    action: "update",
    title: `Update ${name} to 10.11.5`,
    target: { kind: "app", id, name },
    status: "running",
    steps: [{ title: "Downloading the new version", status: "running" }],
    startedAt: now,
  };
  const failed: Operation = {
    ...running,
    status: "failed",
    finishedAt: now,
    steps: [
      { title: "Downloading the new version", status: "succeeded" },
      { title: "Waiting until it's healthy", status: "failed" },
      {
        title: "Going back to the version before",
        status: recovered ? "succeeded" : "failed",
      },
    ],
    problem: recovered
      ? `The new version of ${name} exited repeatedly. The previous version is running again with its earlier data.`
      : "The disk of this machine is full. Free up some space, and try again. The version before is back, but it doesn't work now either.",
    ...(recovered && { appRecovered: true as const }),
  };
  return { name, path, app, running, failed };
}

test("a failed update leads with recovery before the retry, with steps under Show details", async ({
  page,
  isMobile,
}) => {
  const { name, path, app, running, failed } = failedUpdateScenario(
    isMobile,
    true,
  );
  const say = await speakForDen(page);
  await logIn(page, path);
  await say("/api/events", "state", { apps: [app], operations: [running] });
  await expect(page.getByText("Downloading the new version")).toBeVisible();
  await say("/api/events", "state", { operations: [failed] });

  const result = page.getByRole("region", { name: "Update result" });
  await expect(result).toBeVisible();
  await expect(result.getByRole("status")).toHaveText(
    `Update failed. ${name} 10.11.4 is running again.`,
  );
  await expect(result).toContainText("Confirmed");
  await expect(result).toContainText(isMobile ? "Cloud server" : "Home server");
  await expect(result).toContainText("10.11.4");
  await expect(result).toContainText("Failed version");
  await expect(result).toContainText("10.11.5");
  await expect(result).toContainText("Restored from before the update.");
  await expect(result).toContainText(
    `The new version of ${name} exited repeatedly.`,
  );

  const retry = page.getByRole("button", { name: "Update app" });
  await expect(retry).toBeVisible();
  const resultBox = await result.boundingBox();
  const retryBox = await retry.boundingBox();
  expect(resultBox!.y).toBeLessThan(retryBox!.y);

  const show = result.getByRole("button", { name: "Show details" });
  await expect(show).toHaveAttribute("aria-expanded", "false");
  await expect(
    result.getByText("Going back to the version before"),
  ).toHaveCount(0);
  await show.click();
  await expect(
    result.getByRole("button", { name: "Hide details" }),
  ).toHaveAttribute("aria-expanded", "true");
  await expect(
    result.getByText("Going back to the version before"),
  ).toBeVisible();
  await expect(result.getByText("Waiting until it's healthy")).toBeVisible();
});

test("an update whose recovery isn't confirmed says so distinctly", async ({
  page,
  isMobile,
}) => {
  const { path, app, running, failed } = failedUpdateScenario(isMobile, false);
  const say = await speakForDen(page);
  await logIn(page, path);
  await say("/api/events", "state", { apps: [app], operations: [running] });
  await expect(page.getByText("Downloading the new version")).toBeVisible();
  await say("/api/events", "state", { operations: [failed] });

  const result = page.getByRole("region", { name: "Update result" });
  await expect(result).toBeVisible();
  await expect(result.getByRole("status")).toHaveText(
    "Update failed. Recovery isn't confirmed.",
  );
  await expect(result).not.toContainText("is running again");
  await expect(result).toContainText("Not confirmed");
  await expect(result).toContainText("Unknown");
  await expect(result).not.toContainText("10.11.4");
  await expect(result).toContainText("10.11.5");
  await expect(result).toContainText("The disk of this machine is full.");
  await result.getByRole("button", { name: "Show details" }).click();
  await expect(
    result.getByText("Going back to the version before"),
  ).toBeVisible();
  await expect(
    result.getByText("Going back to the version before, failed"),
  ).toBeVisible();
});

test("an app is removed with the choice about its data, and can come back", async ({
  page,
  isMobile,
}) => {
  const [name, path] = isMobile
    ? ["Wallos", "/apps/cloud-server/wallos"]
    : ["Stirling PDF", "/apps/home-server/stirling-pdf"];
  await logIn(page, path);
  await page.getByRole("button", { name: "Remove app" }).click();
  const question = page.getByRole("alertdialog", { name: `Remove ${name}?` });
  const keep = question.getByRole("switch", { name: "Keep its data" });
  await expect(keep).toBeChecked();
  await keep.click();
  await expect(question).toContainText("deleted for good");
  await keep.click();
  const git = question.getByRole("switch", { name: "Keep it in Git" });
  await expect(git).not.toBeChecked();
  await git.click();
  const sent = page.waitForRequest("**/api/apps/remove");
  await question.getByRole("button", { name: "Remove app" }).click();
  expect((await sent).postDataJSON()).toMatchObject({
    ...{ keepData: true, fromGit: false },
  });
  await expect(question).toBeHidden();
  await expect(page.getByRole("button", { name: "Start app" })).toBeEnabled({
    timeout: 15_000,
  });
  await expect(page.getByText(/^Its data is in /)).toBeVisible();

  // What is left of it in Git can go too.
  // The success message can cover the second removal button on a phone.
  const close = page.getByLabel("Close message").first();
  await page.addLocatorHandler(close, () => close.click(), { times: 1 });
  const rest = page.getByRole("region", { name: "Remove from Git" });
  await rest.getByRole("button", { name: "Remove app" }).click();
  await question.getByRole("button", { name: "Remove app" }).click();
  await expect(title(page, `${name} is gone`)).toBeVisible({
    timeout: 15_000,
  });
});

test("SnakeDen doesn't offer to remove what it needs", async ({ page }) => {
  await logIn(page, "/apps/cloud-server/caddy");
  await expect(page.getByRole("button", { name: "Restart app" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Remove app" })).toBeHidden();
});

test("a secret gets a new value that nobody can read afterwards", async ({
  page,
  isMobile,
}) => {
  const path = isMobile
    ? "/apps/cloud-server/planka"
    : "/apps/home-server/immich";
  await logIn(page, `${path}/settings`);
  const secrets = page.getByRole("region", { name: "Secrets" });
  const change = secrets.getByRole("button", {
    name: "Change value of DB_PASSWORD",
  });
  await change.click();
  const field = secrets.getByLabel("New value for DB_PASSWORD");
  await expect(field).toBeFocused();
  await expect(field).toHaveAttribute("type", "password");
  await field.fill("a new password");
  await expect(page.getByText("New value for DB_PASSWORD")).toBeVisible();
  await secrets
    .getByRole("button", { name: "Keep DB_PASSWORD as it is" })
    .click();
  await expect(page.getByText("No changes yet")).toBeVisible();

  await secrets.getByRole("button", { name: "Add secret" }).click();
  await secrets.getByLabel("Name of the new secret").fill("DB_PASSWORD");
  await expect(page.getByText("is already in the list")).toBeVisible();
  await secrets.getByLabel("Name of the new secret").fill("API_KEY");
  await secrets.getByLabel("New value for API_KEY").fill("hunter2 hunter2");
  const answer = page.waitForResponse((response) =>
    response.url().endsWith("/api/apps/settings"),
  );
  await page.getByRole("button", { name: "Save changes" }).click();
  expect(await (await answer).text()).not.toContain("hunter2");
  await expect(page).toHaveURL(new RegExp(`${path}$`), { timeout: 20_000 });

  await page.goto(`${path}/settings`);
  await expect(
    secrets.getByRole("button", { name: "Change value of API_KEY" }),
  ).toBeVisible();
  const files = await page.request.get(
    `/api/apps/settings?id=${path.slice("/apps/".length)}`,
  );
  expect(await files.text()).not.toContain("hunter2");
});

test("the other files of an app can be changed as text", async ({ page }) => {
  await logIn(page, "/apps/home-server/jellyfin/settings");
  const row = page.getByRole("button", { name: /^app\.toml/ });
  await expect(row).toHaveAttribute("aria-expanded", "false");
  await row.click();
  const text = page.getByLabel("Text of app.toml");
  await expect(text).toHaveValue(/updates = "ask"/);
  await text.fill('name = "Jellyfin"\nupdates = "sometimes"\n');
  await expect(page.locator("#changes")).toContainText(
    "home-server/jellyfin/app.toml",
  );
  await page.getByRole("button", { name: "Save changes" }).click();
  // The checks of the config repo look at it before Git gets it.
  await expect(page.locator("#changes").getByRole("alert")).toContainText(
    "app.toml",
  );
});

test("after a failed change, Git has the new secrets and nothing is left to save", async ({
  page,
}) => {
  const say = await speakForDen(page);
  const id = "home-server/jellyfin";
  let secrets: Partial<AppSettings> = { secrets: [], secretsVersion: "1" };
  await page.route("**/api/apps/settings?*", async (route) => {
    const answer = await route.fetch();
    await route.fulfill({ json: { ...(await answer.json()), ...secrets } });
  });
  const operation: Operation = {
    ...{ id: "change-1", action: "settings", status: "running", steps: [] },
    title: "Change the settings of Jellyfin",
    target: { kind: "app", id, name: "Jellyfin" },
    startedAt: new Date().toISOString(),
  };
  await page.route("**/api/apps/settings", (route) =>
    route.fulfill({ json: operation }),
  );
  await logIn(page, `/apps/${id}/settings`);
  await page.getByRole("button", { name: "Add secret" }).click();
  await page.getByLabel("Name of the new secret").fill("TOKEN");
  await page.getByLabel("New value for TOKEN").fill("a value");
  await page.getByRole("button", { name: "Save changes" }).click();
  secrets = { secrets: ["TOKEN"], secretsVersion: "2" };
  const failed = { ...operation, status: "failed", problem: "It crashes." };
  await say("/api/events", "state", { operations: [operation] });
  await say("/api/events", "state", { operations: [failed] });

  await expect(page.getByText("It crashes.")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Change value of TOKEN" }),
  ).toBeVisible();
  await expect(page.getByLabel("Name of the new secret")).toBeHidden();
  await expect(page.getByText("is already in the list")).toBeHidden();
});

test("an app that can't be installed says why", async ({ page }) => {
  const say = await speakForDen(page);
  await logIn(page, "/apps/home-server/jellyfin");
  const app: App = {
    ...{ id: "home-server/jellyfin", machineId: "home-server" },
    ...{ name: "Jellyfin", state: "stopped", services: [], links: [] },
    ...{ updateAvailable: false, actions: [] },
    installProblem: "compose.yaml, line 3: Mount a folder.",
  };
  await say("/api/events", "state", { apps: [app] });
  await expect(page.getByText("Jellyfin can't be installed yet")).toBeVisible();
  await expect(page.getByText(app.installProblem!)).toBeVisible();
  await say("/api/events", "state", {
    apps: [{ ...app, state: "running" }],
    loads: [
      {
        ...{ machineId: app.machineId, vms: [] },
        apps: [{ id: app.id, memoryBytes: 2 ** 29, cores: 0.42 }],
      },
    ],
  });
  await expect(page.getByText("512 MB")).toBeVisible();
  await expect(page.getByText("0.4 cores")).toBeVisible();
});
