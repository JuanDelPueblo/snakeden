import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import {
  cp,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, logIn, test, title } from "./app.ts";

/** Waits until the service worker has every file of the app. */
async function waitUntilKept(page: Page) {
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  await expect
    .poll(() =>
      page.evaluate(() => navigator.serviceWorker.controller !== null),
    )
    .toBe(true);
}

test("the app opens offline with the last known state", async ({
  page,
  context,
}) => {
  await logIn(page, "/apps");
  await expect(page.getByText("Jellyfin")).toBeVisible();
  await waitUntilKept(page);

  await context.setOffline(true);
  // Pages keep the state when they go to the background or close.
  await page.reload();
  await expect(page.getByText("Jellyfin")).toBeVisible();
  await expect(page.getByText("Not connected.")).toBeVisible();
  // This page was never open before.
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "Storage" })
    .click();
  await expect(title(page, "Storage")).toBeVisible();

  await context.setOffline(false);
  await expect(page.getByText("Not connected.")).toBeHidden();
});

test("the login opens offline and works once there is a connection", async ({
  page,
  context,
}) => {
  await page.goto("/");
  await expect(title(page, "Log in to SnakeDen")).toBeVisible();
  await waitUntilKept(page);

  await context.setOffline(true);
  await page.reload();
  const password = page.getByLabel("Password", { exact: true });
  await password.fill("snakeden-sample");
  await password.press("Enter");
  await expect(page.getByRole("alert")).toContainText("Check your connection");

  await context.setOffline(false);
  await password.press("Enter");
  await expect(title(page, "Home")).toBeVisible();
});

test("the standalone app stays dark with a light device and an old light choice", async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: "light" });
  await page.addInitScript(() => {
    localStorage.setItem("theme", "light");
    const { matchMedia } = globalThis;
    Object.defineProperty(globalThis, "matchMedia", {
      value: (query: string) =>
        matchMedia(query.replace("(display-mode: standalone)", "all")),
      configurable: true,
    });
  });
  await page.goto("/");
  await expect(title(page, "Log in to SnakeDen")).toBeVisible();
  expect(
    await page.evaluate(() => matchMedia("(display-mode: standalone)").matches),
  ).toBe(true);
  const root = page.locator("html");
  await expect(root).toHaveCSS("color-scheme", "dark");
  await expect(root).not.toHaveClass(/\b(?:dark|light)\b/);
  await expect(page.locator('meta[name="color-scheme"]')).toHaveAttribute(
    "content",
    "dark",
  );
  await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute(
    "content",
    "#0d110f",
  );

  await logIn(page, "/settings");
  await expect(
    page.getByRole("region", { name: "Device", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Install SnakeDen" }),
  ).toHaveCount(0);
  await expect(root).toHaveCSS("color-scheme", "dark");
  await page.reload();
  await expect(title(page, "Settings")).toBeVisible();
  await expect(root).toHaveCSS("color-scheme", "dark");
  await expect(root).not.toHaveClass(/\b(?:dark|light)\b/);
});

test("nothing from the den ends up in the browser's cache", async ({
  page,
}) => {
  await logIn(page);
  await waitUntilKept(page);
  const kept = await page.evaluate(async () => {
    const names = await caches.keys();
    const lists = await Promise.all(
      names.map(async (name) => (await caches.open(name)).keys()),
    );
    return lists.flat().map(({ url }) => new URL(url).pathname);
  });
  expect(kept).toContain("/");
  expect(kept.filter((path) => path.startsWith("/api"))).toEqual([]);
});

/** The built app on a port of its own, where a test can put a new version. */
const updating = test.extend<{
  den: {
    url: string;
    /** Replaces the app, as a deployment does. Every file gets a new name, so the old ones are gone. */
    release: (version: string) => Promise<void>;
    /** Starts the den again with the same app. */
    restart: () => Promise<void>;
  };
}>({
  den: async ({ browserName: _ }, use, { parallelIndex, project }) => {
    const { port: builtPort } = new URL(project.use.baseURL!);
    const url = `http://localhost:${Number(builtPort) + 2 + parallelIndex}`;
    const folder = await mkdtemp(join(tmpdir(), "snakeden-"));
    const web = join(folder, "web");
    let server: ChildProcess | undefined;

    const start = async () => {
      const started = spawn("bun", [join(folder, "main.js")], {
        env: {
          ...process.env,
          NODE_ENV: "production",
          SAMPLE: "homelab",
          PORT: new URL(url).port,
          DEN_URL: url,
          DEN_PASSWORD: "snakeden-sample",
          DEN_SESSION_KEY: "only for tests, never for a real homelab",
          DEN_DATA: join(folder, "data"),
          HTTPS_PROXY: "http://127.0.0.1:9",
          https_proxy: "http://127.0.0.1:9",
        },
      });
      server = started;
      await expect
        .poll(() => {
          // Another server at this address would answer in its place.
          if (started.exitCode !== null) throw new Error("The den stopped.");
          return fetch(`${url}/api/health`)
            .then(({ ok }) => ok)
            .catch(() => false);
        })
        .toBe(true);
    };
    const stop = async () => {
      if (!server || server.exitCode !== null) return;
      const stopped = once(server, "exit");
      server.kill();
      await stopped;
    };
    const release = async (version: string) => {
      await stop();
      const assets = join(web, "assets");
      const names = (await readdir(assets)).map((name) => {
        const [, start, end] = /^(.+?)(?:_\w+)?(\.\w+)$/.exec(name)!;
        return [name, `${start}_${version}${end}`] as const;
      });
      for (const [from, to] of names) {
        await rename(join(assets, from), join(assets, to));
      }
      for (const name of await readdir(web, { recursive: true })) {
        if (!/\.(html|js|css)$/.test(name)) continue;
        let text = await readFile(join(web, name), "utf8");
        for (const [from, to] of names) text = text.replaceAll(from, to);
        text = text
          .replace(/data-version="\w+"/, `data-version="${version}"`)
          .replace(/version:"\w+"/g, `version:"${version}"`);
        await writeFile(join(web, name), text);
      }
      await start();
    };

    const restart = async () => {
      await stop();
      await start();
    };

    try {
      await cp("dist", folder, { recursive: true });
      await start();
      await use({ url, release, restart });
    } finally {
      await stop();
      await rm(folder, { recursive: true, force: true });
    }
  },
});

updating(
  "two devices share Home, reject a stale edit and see the saved order after restart",
  async ({ page, browser, den }) => {
    const other = await browser.newPage({
      viewport: { width: 1280, height: 820 },
      serviceWorkers: "block",
    });
    const edit = async (client: Page, name: string) => {
      await client.getByRole("link", { name: "Edit Home" }).click();
      await client.getByRole("button", { name: "Edit Files section" }).click();
      const form = client.getByRole("dialog");
      await form.getByRole("textbox", { name: "Section name" }).fill(name);
      await form
        .getByRole("combobox", { name: "Position" })
        .selectOption({ label: "First" });
      await form.getByRole("button", { name: "Apply changes" }).click();
      await expect(
        client.getByRole("button", { name: "Save layout" }),
      ).toBeEnabled();
    };
    const files = (client: Page) =>
      client.getByRole("region", { name: "Work", exact: true });
    try {
      await logIn(page, den.url);
      await logIn(other, den.url);
      await edit(page, "Work");
      await edit(other, "My files");
      await page.getByRole("button", { name: "Save layout" }).click();
      await expect(files(page)).toContainText("Nextcloud");
      await expect(other.getByRole("alert")).toContainText(
        "Home changed on another device",
      );
      await expect(
        other.getByRole("button", { name: "Save layout" }),
      ).toBeDisabled();
      await other.getByRole("button", { name: "Reload layout" }).click();
      await other
        .getByRole("alertdialog")
        .getByRole("button", { name: "Reload layout" })
        .click();
      await expect(
        other.getByRole("button", { name: "Edit Work section" }),
      ).toBeVisible();
      await expect(other.getByRole("alertdialog")).toHaveCount(0);
      await other
        .getByRole("main")
        .getByRole("button", { name: "Cancel", exact: true })
        .click();
      await expect(files(other)).toContainText("Nextcloud");

      await den.release("second");
      await other.reload();
      await expect(files(other)).toContainText("Nextcloud");
      await expect(other.getByRole("heading", { level: 2 }).first()).toHaveText(
        "Work",
      );
      await other.getByRole("link", { name: "Edit Home" }).click();
      await other.getByRole("button", { name: "Reset layout" }).click();
      await other
        .getByRole("alertdialog")
        .getByRole("button", { name: "Reset layout" })
        .click();
      for (const device of [page, other]) {
        await expect(
          device.getByRole("region", { name: "Files", exact: true }),
        ).toContainText("Nextcloud");
        await expect(files(device)).toHaveCount(0);
      }
    } finally {
      await other.close();
    }
  },
);

/** What the browser does by itself when someone comes back to the app. */
const lookForUpdate = (page: Page) =>
  page.evaluate(async () => {
    await (await navigator.serviceWorker.ready).update();
  });

const offer = (page: Page) => page.getByText("A new version is ready");
const reload = (page: Page) =>
  page.getByRole("button", { name: "Reload app", exact: true }).click();

async function expectVersion(page: Page, version: string) {
  await expect(page.locator("html")).toHaveAttribute("data-version", version);
}

/** Browsers do this by themselves when a service worker has had nothing to do for half a minute. */
async function stopWorkers(page: Page) {
  const browser = await page.context().newCDPSession(page);
  await browser.send("ServiceWorker.enable");
  await browser.send("ServiceWorker.stopAllWorkers");
  await browser.detach();
}

/** A page of the new version first has to load, and then the browser decides when the old one goes. */
async function expectOnlyFilesOf(page: Page, version: string) {
  const kept = () => page.evaluate(() => caches.keys());
  await expect(async () => {
    try {
      await expect.poll(kept, { timeout: 8000 }).toEqual([`app-${version}`]);
    } catch (error) {
      // It can take Chromium half a minute to find out that the old one has nothing to do.
      await stopWorkers(page);
      await page.reload();
      throw error;
    }
  }).toPass();
}

async function open(page: Page, section: string) {
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: section })
    .click();
}

/** Restarts the den with the same app, and then with another one, while the page stays as it is. */
async function updateUnderThePage(
  page: Page,
  den: { release: (to: string) => Promise<void>; restart: () => Promise<void> },
) {
  const before = await page.locator("html").getAttribute("data-version");
  const reconnected = page.waitForResponse(
    (response) => response.url().endsWith("/api/events") && response.ok(),
    { timeout: 20_000 },
  );
  await den.restart();
  await reconnected;
  // Long enough to have looked and offered.
  await page.waitForTimeout(3000);
  await expect(offer(page)).toHaveCount(0);

  await den.release("second");
  await expect(offer(page)).toBeVisible({ timeout: 30_000 });
  await expect(offer(page)).toHaveCount(1);
  // Nothing moves until the person says so.
  await expectVersion(page, before!);
  await reload(page);
  await expectVersion(page, "second");
  await expect(offer(page)).toBeHidden();
}

updating(
  "a page that stays open hears of a new version after a restart of the den",
  async ({ page, den }) => {
    updating.slow();
    await logIn(page, den.url);
    await waitUntilKept(page);
    await updateUnderThePage(page, den);
    // Not the old page from the cache.
    await page.reload();
    await expectVersion(page, "second");
  },
);

updating(
  "a new version waits for the person and then replaces everything",
  async ({ page, context, den }) => {
    // The first page starts without a service worker, the second one with it.
    await logIn(page, den.url);
    await waitUntilKept(page);
    const other = await context.newPage();
    await other.goto(den.url);
    await expect(title(other, "Home")).toBeVisible();

    await den.release("second");
    await lookForUpdate(page);
    await expect(offer(page)).toBeVisible();
    await expect(offer(other)).toBeVisible();
    await page.reload();
    await expect(offer(page)).toBeVisible();
    await expect(page.locator("html")).not.toHaveAttribute(
      "data-version",
      "second",
    );
    // The old version still has everything it needs.
    await open(page, "Storage");
    await expect(title(page, "Storage")).toBeVisible();

    await stopWorkers(page);
    await reload(other);
    for (const one of [page, other]) {
      await expectVersion(one, "second");
      await expect(offer(one)).toBeHidden();
    }
    await expect(title(page, "Storage")).toBeVisible();
    await expectOnlyFilesOf(page, "second");
  },
);

updating(
  "someone who stays for what isn't saved is asked only once",
  async ({ page, den }) => {
    await logIn(page, `${den.url}/apps/home-server/jellyfin/settings`);
    await waitUntilKept(page);
    const zone = page.getByRole("textbox", { name: "TZ", exact: true });
    await zone.fill("Etc/UTC");
    await den.release("second");
    await lookForUpdate(page);
    let questions = 0;
    let isLeaving = false;
    page.on("dialog", (dialog) => {
      questions += 1;
      return isLeaving ? dialog.accept() : dialog.dismiss();
    });
    await reload(page);
    await expect.poll(() => questions).toBe(1);
    // Long enough to ask again.
    await page.waitForTimeout(7000);
    expect(questions).toBe(1);
    await expect(zone).toHaveValue("Etc/UTC");

    // The offer stays for later.
    isLeaving = true;
    await reload(page);
    await expectVersion(page, "second");
  },
);

updating(
  "a third version can arrive while the second one takes over",
  async ({ page, context, den }) => {
    await logIn(page, den.url);
    await waitUntilKept(page);
    await den.release("second");
    await lookForUpdate(page);
    await expect(offer(page)).toBeVisible();

    await den.release("third");
    await lookForUpdate(page);
    await reload(page);
    // Whichever of the two it got, nothing is missing, and the way to the third one is open.
    await expect(page.locator("html")).toHaveAttribute(
      "data-version",
      /second|third/,
    );
    await expect(title(page, "Home")).toBeVisible();
    await expect(async () => {
      if (
        (await page.locator("html").getAttribute("data-version")) !== "third"
      ) {
        await reload(page);
      }
      await expectVersion(page, "third");
    }).toPass();
    await context.setOffline(true);
    await page.reload();
    await expectVersion(page, "third");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  },
);

updating(
  "a page that missed the update goes on working",
  async ({ page, context, den }) => {
    await page.addInitScript(() => {
      navigator.serviceWorker.addEventListener("message", (event) =>
        event.stopImmediatePropagation(),
      );
    });
    await logIn(page, den.url);
    await waitUntilKept(page);
    const other = await context.newPage();
    await other.goto(den.url);
    await den.release("second");
    await lookForUpdate(other);
    await reload(other);
    await expectVersion(other, "second");
    await expectOnlyFilesOf(other, "second");
    await expect(page.locator("html")).not.toHaveAttribute(
      "data-version",
      "second",
    );
    await open(page, "Storage");
    await expect(title(page, "Storage")).toBeVisible();
  },
);

updating.describe("in a browser that keeps nothing", () => {
  updating.use({ serviceWorkers: "block" });

  updating(
    "a page hears of a new version and only has to load again",
    async ({ page, den }) => {
      updating.slow();
      await logIn(page, den.url);
      await updateUnderThePage(page, den);
    },
  );

  updating(
    "an old page moves on when a part of it is gone",
    async ({ page, den }) => {
      await logIn(page, den.url);
      await den.release("second");
      await open(page, "Storage");
      await expect(title(page, "Storage")).toBeVisible();
      await expectVersion(page, "second");
    },
  );
});

updating(
  "a page that was loaded past the service worker can move on too",
  async ({ page, context, den }) => {
    await logIn(page, den.url);
    await waitUntilKept(page);
    const other = await context.newPage();
    await other.goto(den.url);
    // What Shift and the reload button do.
    const browser = await context.newCDPSession(page);
    await Promise.all([
      page.waitForEvent("load"),
      browser.send("Page.reload", { ignoreCache: true }),
    ]);
    await expect(title(page, "Home")).toBeVisible();
    expect(
      await page.evaluate(() => navigator.serviceWorker.controller),
    ).toBeNull();

    await den.release("second");
    await lookForUpdate(page);
    await reload(page);
    await expectVersion(page, "second");
    await expectVersion(other, "second");
  },
);
