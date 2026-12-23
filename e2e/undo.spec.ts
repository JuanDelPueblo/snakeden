import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import type { App, AppUndo } from "../src/core/types.ts";
import type { SettingsFile } from "../src/features/apps/settings-api.ts";
import { expect, logIn, speakForDen, test as shared, title } from "./app.ts";

/** A new den for each test, because these take apps away that others count on. */
const test = shared.extend<{ den: string }>({
  den: async ({ browserName: _ }, use, { parallelIndex, project }) => {
    const { port } = new URL(project.use.baseURL!);
    const url = `http://localhost:${Number(port) + 20 + parallelIndex}`;
    const folder = await mkdtemp(join(tmpdir(), "snakeden-"));
    const server = spawn("bun", ["dist/main.js"], {
      env: {
        ...process.env,
        NODE_ENV: "production",
        SAMPLE: "homelab",
        PORT: new URL(url).port,
        DEN_URL: url,
        DEN_PASSWORD: "snakeden-sample",
        DEN_SESSION_KEY: "only for tests, never for a real homelab",
        DEN_DATA: folder,
        HTTPS_PROXY: "http://127.0.0.1:9",
        https_proxy: "http://127.0.0.1:9",
      },
    });
    let said = "";
    server.stderr.on("data", (text) => (said += text));
    try {
      await expect
        .poll(() => {
          if (server.exitCode !== null) {
            throw new Error(`The den stopped. ${said}`);
          }
          return fetch(`${url}/api/health`)
            .then(({ ok }) => ok)
            .catch(() => false);
        })
        .toBe(true);
      await use(url);
    } finally {
      if (server.exitCode === null) {
        const stopped = once(server, "exit");
        server.kill();
        await stopped;
      }
      await rm(folder, { recursive: true, force: true });
    }
  },
});
test.setTimeout(60_000);

/** Long enough for a change with all of its steps. */
const change = { timeout: 30_000 };
const button = (page: Page, name: string) =>
  page.getByRole("button", { name, exact: true });

test("a bad update is taken back, and its version stays out until it's allowed", async ({
  page,
  den,
}) => {
  await logIn(page, `${den}/apps/home-server/paperless-ngx`);
  const card = page.getByRole("region", { name: "Go back to 2.20.2" });
  await expect(card).toContainText(/goes back to .+\. What was added since/);
  // It comes before everything else that could be done.
  await expect(page.getByRole("heading", { level: 2 }).nth(1)).toHaveText(
    "Go back to 2.20.2",
  );
  await button(page, "Go back to old version").click();
  const question = page.getByRole("alertdialog", {
    name: "Go back to 2.20.2?",
  });
  await expect(question).toContainText(
    "Paperless-ngx goes from 2.20.3 to 2.20.2",
  );
  await expect(question).toContainText("What was added since is lost.");
  await question
    .getByRole("button", { name: "Go back to old version" })
    .click();

  await expect(page.getByText("Putting its data back")).toBeVisible(change);
  await expect(title(page, "Paperless-ngx")).toBeFocused();
  await expect(title(page, "Paperless-ngx")).toBeInViewport();
  await expect(card).toBeHidden();
  await expect(button(page, "Start app")).toBeHidden();
  await expect(page.getByText("Paperless-ngx went back to 2.20.2")).toBeVisible(
    change,
  );

  await expect(title(page, "Paperless-ngx")).toBeFocused();

  const blocked = page.getByText("You went back from this version.");
  await expect(blocked).toBeVisible();
  await expect(button(page, "Restart app")).toBeEnabled();
  await expect(button(page, "Update app")).toBeHidden();
  await button(page, "Allow this version").click();
  await expect(blocked).toBeHidden();
  await expect(page.getByText("Update ready")).toBeVisible();
  await expect(button(page, "Update app")).toBeEnabled();
});

test("an update that breaks its app offers the way back, and names what stays", async ({
  page,
  den,
}) => {
  await logIn(page, `${den}/apps/home-server/immich`);
  await button(page, "Update app").click();
  await page
    .getByRole("alertdialog", { name: "Update Immich?" })
    .getByRole("button", { name: "Update app" })
    .click();
  const card = page.getByRole("region", { name: "Go back to v2.4.1" });
  await expect(card.getByRole("button", { name: "Go back" })).toBeEnabled(
    change,
  );
  await expect(page.getByText("Unhealthy").first()).toBeVisible();
  await expect(card).toContainText(
    "The files in /mnt/tank/photos stay as they are.",
  );
});

test("without a whole copy of the data, only the version goes back", async ({
  page,
  den,
}) => {
  await logIn(page, `${den}/apps/home-server/nextcloud`);
  await button(page, "Update app").click();
  await page
    .getByRole("alertdialog", { name: "Update Nextcloud?" })
    .getByRole("button", { name: "Update app" })
    .click();
  await expect(page.getByText("Nextcloud updated")).toBeVisible(change);
  const card = page.getByRole("region", { name: "Go back to 32-apache" });
  await expect(card).toContainText("The app's data stays as it is.");
  await expect(card).not.toContainText("lost");
});

/** Finishes the install that the den starts with, so that there is an app of its own. */
async function openLinkding(page: Page, den: string) {
  await logIn(page, `${den}/apps/cloud-server/linkding`);
  await button(page, "Try again").click();
  // The page of the unfinished install has a button with the same name.
  await expect(page.getByText("Linkding installed").first()).toBeVisible(
    change,
  );
  await expect(button(page, "Remove app")).toBeEnabled(change);
  await button(page, "Remove app").click();
  const question = page.getByRole("alertdialog", { name: "Remove Linkding?" });
  const keep = question.getByRole("radio", { name: "Keep its data" });
  await expect(keep).toBeChecked();
  return question;
}

test("removing keeps the data unless someone chooses otherwise", async ({
  page,
  den,
}) => {
  const question = await openLinkding(page, den);
  await question.getByRole("button", { name: "Remove app" }).click();
  await expect(question).toBeHidden();
  await expect(page.getByText("Removed, data kept")).toBeVisible(change);
  await expect(title(page, "Linkding")).toBeFocused();
  await page.getByRole("main").getByRole("link", { name: "Apps" }).click();
  await expect(page.getByText(/^\d+ apps$/)).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Kept data" }).getByText("Linkding"),
  ).toBeVisible();
});

test("an app that is removed with its data says so and leads to the others", async ({
  page,
  den,
}) => {
  const question = await openLinkding(page, den);
  await question
    .getByRole("radio", { name: /^Delete its data too \(/ })
    .check();
  await question.getByRole("button", { name: "Remove app and data" }).click();
  await expect(page.getByText("Removing its files from Git")).toBeVisible(
    change,
  );
  await expect(title(page, "Linkding")).toBeFocused();
  await expect(page.getByText("Linkding was removed")).toBeVisible(change);
  await expect(
    page.getByRole("group", { name: "Linkding was removed" }),
  ).toBeFocused();
  // The keyboard goes on from there.
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Go to Apps" })).toBeFocused();
  await expect(page.getByText("Its data was deleted too.")).toBeVisible();
  await page.getByRole("link", { name: "Go to Apps" }).click();
  await expect(title(page, "Apps")).toBeVisible();
  await expect(page.getByText(/^\d+ apps$/)).toBeVisible();
  await expect(page.getByText("Linkding")).toHaveCount(0);
});

test("a removal that isn't what the person saw is asked about again", async ({
  page,
  den,
  isMobile,
}) => {
  const question = await openLinkding(page, den);
  await question.getByRole("radio", { name: /^Delete its data/ }).check();

  // Somebody saves other settings while the question is open.
  const id = "cloud-server/linkding";
  const settings = `${den}/api/apps/settings`;
  const found = await page.request.get(`${settings}?id=${id}`);
  const { files } = (await found.json()) as { files: SettingsFile[] };
  const saved = await page.request.post(settings, {
    headers: { origin: den },
    data: {
      id,
      files: files.map(({ file, version, text }) => ({
        file,
        seen: version,
        text: `${text}# Changed\n`,
      })),
    },
  });
  expect(saved.status()).toBe(200);
  await expect(
    page.getByText("Changed the settings of Linkding").first(),
  ).toBeAttached(change);

  await question.getByRole("button", { name: "Remove app and data" }).click();
  await expect(question.getByRole("alert")).toContainText(
    "Something about Linkding has changed since you looked.",
  );
  await expect(
    question.getByRole("radio", { name: "Keep its data" }),
  ).toBeChecked();
  if (!isMobile) return;
  // The question lies over the page, so Back closes it.
  await page.evaluate(() => dispatchEvent(new PopStateEvent("popstate")));
  await expect(question).toBeHidden();
});

test("data that can't be deleted says why, and offers no choice", async ({
  page,
  den,
}) => {
  await logIn(page, `${den}/apps/home-server/grafana`);
  await button(page, "Remove app").click();
  const question = page.getByRole("alertdialog", { name: "Remove Grafana?" });
  await expect(question).toContainText(
    "Its data stays. SnakeDen didn't install this app",
  );
  await expect(question.getByRole("radio")).toHaveCount(0);
  await question.getByRole("button", { name: "Remove app" }).click();
  await expect(page.getByText("Grafana was removed")).toBeVisible(change);
  await expect(
    page.getByText(
      "Its data is still on Home server, in /mnt/tank/apps/grafana/grafana and /mnt/tank/apps/grafana/metrics.",
    ),
  ).toBeVisible();
});

// The pretend homelab can't stop in the middle of going back, and nobody else merges anything there.

const undo: AppUndo = {
  id: "undo-1",
  version: "1.9",
  from: "2.0",
  at: new Date().toISOString(),
  restoresData: true,
};
const wiki: App = {
  id: "home-server/wiki",
  machineId: "home-server",
  name: "Wiki",
  state: "running",
  services: [{ name: "app", image: "wiki:1.9", state: "running" }],
  links: [],
  updateAvailable: false,
  actions: ["restart", "stop"],
  removable: true,
};

/** Shows an app that only the test knows, and collects what is sent to an address. */
async function openWiki(page: Page, app: Partial<App>, path: string) {
  const bodies: unknown[] = [];
  await page.route(`**${path}`, (route) => {
    bodies.push(route.request().postDataJSON());
    return route.fulfill({ status: 409, json: { problem: "Not now." } });
  });
  const say = await speakForDen(page);
  await logIn(page, "/apps/home-server/wiki");
  await say("/api/events", "state", {
    apps: [{ ...wiki, ...app }],
    installs: [],
    operations: [],
  });
  await expect(title(page, "Wiki")).toBeVisible();
  return bodies;
}

shared(
  "going back that stopped in the middle can only go on",
  async ({ page }) => {
    const bodies = await openWiki(
      page,
      {
        state: "stopped",
        services: [],
        actions: ["start"],
        undo: { ...undo, unfinished: true },
      },
      "/api/apps/undo",
    );
    await expect(
      page.getByText("Wiki hasn't gone back to 1.9 yet"),
    ).toBeVisible();
    await expect(button(page, "Start app")).toBeHidden();
    await button(page, "Continue going back").click();
    await expect(page.getByText("Not now.")).toBeVisible();
    expect(bodies).toEqual([{ id: wiki.id, undo: "undo-1" }]);
  },
);

shared(
  "going back can be given up, and the page says what is left",
  async ({ page }) => {
    const bodies = await openWiki(
      page,
      { state: "stopped", services: [], undo: { ...undo, unfinished: true } },
      "/api/apps/undo/stop",
    );
    await button(page, "Stop going back").click();
    const question = page.getByRole("alertdialog", {
      name: "Stop going back?",
    });
    await expect(question).toContainText("Wiki stays on 2.0");
    await question.getByRole("button", { name: "Stop going back" }).click();
    await expect(question.getByRole("alert")).toContainText("Not now.");
    expect(bodies).toEqual([{ id: wiki.id, undo: "undo-1" }]);

    const text = "The data of Wiki wasn't changed. Git has version 2.0.";
    await page.route("**/api/apps/undo/stop", (route) =>
      route.fulfill({ json: { text } }),
    );
    await question.getByRole("button", { name: "Stop going back" }).click();
    await expect(question).toBeHidden();
    await expect(page.getByText(text)).toBeVisible();
  },
);

shared(
  "a blocked version that came into Git without a proposal can be allowed",
  async ({ page }) => {
    const blocked = [
      { service: "app", version: "2.0" },
      { service: "worker", version: "2.0" },
    ];
    const bodies = await openWiki(page, { blocked }, "/api/apps/allow");
    const card = page.getByRole("region", { name: "Version on hold" });
    await expect(card.getByText("2.0", { exact: true })).toBeVisible();
    await expect(card).toContainText("You went back from this version.");
    await button(page, "Allow this version").click();
    await expect(page.getByText("Not now.")).toBeVisible();
    expect(bodies).toEqual([{ id: wiki.id, blocked }]);
  },
);
