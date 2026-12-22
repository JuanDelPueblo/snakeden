import type { Page } from "@playwright/test";
import type { App, AppUndo, Operation } from "../src/core/types.ts";
import type { Removal } from "../src/features/apps/install/shared.ts";
import { expect, logIn, speakForDen, test, title } from "./app.ts";

const undo: AppUndo = {
  id: "undo-1",
  version: "1.9",
  from: "2.0",
  at: new Date().toISOString(),
  restoresData: true,
  leaves: ["/mnt/tank/photos"],
};
const wiki: App = {
  id: "home-server/wiki",
  machineId: "home-server",
  name: "Wiki",
  description: "Notes for the whole family",
  state: "unhealthy",
  services: [{ name: "app", image: "wiki:2.0", state: "unhealthy" }],
  links: [{ label: "Open", url: "https://wiki.example.com" }],
  updateAvailable: false,
  actions: ["restart", "stop"],
  dataBytes: 12e9,
  removable: true,
  undo,
};
const operation = (more: Partial<Operation>): Operation => ({
  id: "0199-remove",
  action: "remove",
  title: "Remove Wiki",
  target: { kind: "app", id: wiki.id, name: wiki.name },
  status: "running",
  steps: [{ title: "Stopping", status: "running" }],
  startedAt: new Date().toISOString(),
  ...more,
});

/** Opens the page of an app that only the test knows, and collects what is sent to an address. */
async function openWiki(page: Page, app: Partial<App> = {}) {
  const say = await speakForDen(page);
  await logIn(page, "/apps/home-server/wiki");
  const show = (next: Partial<App> = {}, operations: Operation[] = []) =>
    say("/api/events", "state", {
      apps: [{ ...wiki, ...app, ...next }],
      installs: [],
      operations,
    });
  await show();
  await expect(title(page, "Wiki")).toBeVisible();
  return { say, show };
}

async function answer(page: Page, path: string, status: number, json: unknown) {
  const bodies: unknown[] = [];
  await page.route(`**${path}`, (route) => {
    bodies.push(route.request().postDataJSON());
    return route.fulfill({ status, json });
  });
  return bodies;
}

test("after a bad update, going back comes first and says what is lost", async ({
  page,
}) => {
  const bodies = await answer(page, "/api/apps/undo", 409, {
    problem: "Not now.",
  });
  const { show } = await openWiki(page);
  const card = page.getByRole("region", { name: "Go back to 1.9" });
  await expect(card).toContainText(/goes back to .+ today too\. What was/);
  await expect(card).toContainText(
    "The files in /mnt/tank/photos stay as they are.",
  );
  await expect(page.getByRole("heading", { level: 2 }).nth(1)).toHaveText(
    "Go back to 1.9",
  );

  await card.getByRole("button", { name: "Go back" }).click();
  const question = page.getByRole("alertdialog", { name: "Go back to 1.9?" });
  await expect(question).toContainText("Wiki goes from 2.0 to 1.9");
  await expect(question).toContainText("What was added since is lost.");
  await question.getByRole("button", { name: "Go back" }).click();
  await expect(question.getByRole("alert")).toContainText("Not now.");
  expect(bodies).toEqual([{ id: wiki.id, undo: "undo-1" }]);
  await question.getByRole("button", { name: "Cancel" }).click();

  await show({ undo: { ...undo, restoresData: false } });
  await expect(card).toContainText("The app's data stays as it is.");
  await expect(card).not.toContainText("lost");
});

test("going back that stopped in the middle can only go on", async ({
  page,
}) => {
  const bodies = await answer(page, "/api/apps/undo", 409, {
    problem: "Not now.",
  });
  await openWiki(page, {
    state: "stopped",
    services: [],
    actions: ["start"],
    undo: { ...undo, unfinished: true },
  });
  await expect(
    page.getByText("Wiki hasn't gone back to 1.9 yet"),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: "Start app" })).toBeHidden();
  await page.getByRole("button", { name: "Continue going back" }).click();
  await expect(page.getByText("Not now.")).toBeVisible();
  expect(bodies).toEqual([{ id: wiki.id, undo: "undo-1" }]);
});

test("a version that someone went back from can be allowed again", async ({
  page,
}) => {
  const bodies = await answer(page, "/api/apps/allow", 200, {});
  await openWiki(page, {
    state: "running",
    undo: undefined,
    updates: [
      {
        id: "example/homelab#7",
        commit: "abc",
        url: "https://github.com/example/homelab/pull/7",
        changes: [{ service: "app", from: "1.9", to: "2.0" }],
        major: true,
        hasNotes: false,
        blocked: true,
        problem: "You went back from this version.",
      },
    ],
  });
  await expect(page.getByText("You went back from this version.")) //
    .toBeVisible();
  await page.getByRole("button", { name: "Allow this version" }).click();
  await expect
    .poll(() => bodies)
    .toEqual([{ id: wiki.id, update: "example/homelab#7" }]);
});

test("a bad update of the real den is taken back, and its version stays out", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, "Both sizes share one den.");
  test.setTimeout(90_000);
  await logIn(page, "/apps/home-server/immich");
  await page.getByRole("button", { name: "Update app" }).click();
  await page
    .getByRole("alertdialog", { name: "Update Immich?" })
    .getByRole("button", { name: "Update app" })
    .click();
  const card = page.getByRole("region", { name: "Go back to v2.4.1" });
  await expect(card.getByRole("button", { name: "Go back" })).toBeEnabled({
    timeout: 30_000,
  });
  await expect(page.getByText("Unhealthy").first()).toBeVisible();
  await expect(card).toContainText("/mnt/tank/photos stay as they are.");

  await card.getByRole("button", { name: "Go back" }).click();
  await page
    .getByRole("alertdialog", { name: "Go back to v2.4.1?" })
    .getByRole("button", { name: "Go back" })
    .click();
  await expect(page.getByText("Taking Immich back to v2.4.1")).toBeVisible();
  await expect(card).toBeHidden();
  await expect(page.getByText("Putting its data back")).toBeVisible({
    timeout: 20_000,
  });
  await expect(page.getByRole("button", { name: "Start app" })).toBeHidden();
  await expect(page.getByText("Immich went back to v2.4.1")).toBeVisible({
    timeout: 45_000,
  });
  await expect(card).toBeHidden();
  await expect(page.getByText("You went back from this version.")) //
    .toBeVisible();
  await page.getByRole("button", { name: "Allow this version" }).click();
  await expect(page.getByText("You went back from this version.")) //
    .toBeHidden();
});

const removal: Removal = {
  id: "seen-1",
  files: ["home-server/wiki/compose.yaml"],
  data: { bytes: 12e9 },
  secrets: 1,
};

test("removing keeps the data unless someone chooses otherwise", async ({
  page,
}) => {
  const bodies = await answer(page, "/api/apps/remove", 200, operation({}));
  await answer(page, "/api/apps/removal?*", 200, removal);
  const { say, show } = await openWiki(page);
  const remove = page.getByRole("button", { name: "Remove app" });
  const question = page.getByRole("alertdialog", { name: "Remove Wiki?" });

  await remove.click();
  await expect(question.getByRole("radio", { name: "Keep its data" })) //
    .toBeChecked();
  await question.getByRole("button", { name: "Remove app" }).click();
  await expect(question).toBeHidden();

  await remove.click();
  await question
    .getByRole("radio", { name: "Delete its data too (12 GB)" })
    .check();
  await question.getByRole("button", { name: "Remove app and data" }).click();
  await expect(question).toBeHidden();
  expect(bodies).toEqual([
    { id: wiki.id, seen: "seen-1", deleteData: false },
    { id: wiki.id, seen: "seen-1", deleteData: true },
  ]);

  await show({ state: "stopped" }, [operation({})]);
  await expect(page.getByText("Stopping")).toBeVisible();
  await expect(remove).toBeDisabled();
  await say("/api/events", "state", {
    apps: [],
    operations: [
      operation({
        status: "succeeded",
        steps: [{ title: "Stopping", status: "succeeded" }],
        finishedAt: new Date().toISOString(),
      }),
    ],
  });
  await expect(page.getByText("Wiki was removed")).toBeVisible();
  await page.getByRole("link", { name: "Go to Apps" }).click();
  await expect(title(page, "Apps")).toBeVisible();
});

test("a removal that isn't what the person saw is asked about again", async ({
  page,
  isMobile,
}) => {
  let bytes = 12e9;
  await page.route("**/api/apps/removal?*", (route) =>
    route.fulfill({
      json: { ...removal, id: `seen-${bytes}`, data: { bytes } },
    }),
  );
  await answer(page, "/api/apps/remove", 409, { problem: "It has changed." });
  await openWiki(page);
  await page.getByRole("button", { name: "Remove app" }).click();
  const question = page.getByRole("alertdialog", { name: "Remove Wiki?" });
  await question.getByRole("radio", { name: /^Delete its data/ }).check();
  bytes = 20e9;
  await question.getByRole("button", { name: "Remove app and data" }).click();
  await expect(question.getByRole("alert")).toContainText(
    "Something has changed.",
  );
  await expect(
    question.getByRole("radio", { name: "Delete its data too (20 GB)" }),
  ).not.toBeChecked();
  if (!isMobile) return;
  // The question lies over the page, so Back closes it.
  await page.evaluate(() => dispatchEvent(new PopStateEvent("popstate")));
  await expect(question).toBeHidden();
});

test("data that can't be deleted says why, and offers no choice", async ({
  page,
}) => {
  await answer(page, "/api/apps/removal?*", 200, {
    ...removal,
    data: { bytes: 12e9, keptBecause: "SnakeDen didn't install this app." },
  });
  await openWiki(page);
  await page.getByRole("button", { name: "Remove app" }).click();
  const question = page.getByRole("alertdialog", { name: "Remove Wiki?" });
  await expect(question).toContainText(
    "Its data stays. SnakeDen didn't install this app.",
  );
  await expect(question.getByRole("radio")).toHaveCount(0);
});
