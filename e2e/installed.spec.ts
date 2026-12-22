import { type ChildProcess, spawn } from "node:child_process";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
  // Pages keep the state when they go to the background or close.
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("den") !== null), {
      timeout: 10_000,
    })
    .toBe(true);

  await context.setOffline(true);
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

test("a new version waits for the person and then replaces everything", async ({
  page,
  baseURL,
}) => {
  const port = Number(new URL(baseURL!).port) + 1;
  const folder = await mkdtemp(join(tmpdir(), "snakeden-"));
  const start = async (): Promise<ChildProcess> => {
    const server = spawn("bun", [join(folder, "main.js")], {
      env: {
        ...process.env,
        NODE_ENV: "production",
        SAMPLE: "homelab",
        PORT: String(port),
        DEN_URL: `http://localhost:${port}`,
        DEN_PASSWORD: "snakeden-sample",
        DEN_SESSION_KEY: "only for tests, never for a real homelab",
        DEN_DATA: join(folder, "data"),
      },
    });
    await expect
      .poll(() =>
        fetch(`http://localhost:${port}/api/health`)
          .then(({ ok }) => ok)
          .catch(() => false),
      )
      .toBe(true);
    return server;
  };
  const stop = async (server: ChildProcess) => {
    const stopped = new Promise((resolve) => server.once("exit", resolve));
    server.kill();
    await stopped;
  };
  const change = async (name: string, from: RegExp, to: string) => {
    const path = join(folder, "web", name);
    const before = await readFile(path, "utf8");
    const after = before.replaceAll(from, to);
    expect(after).not.toBe(before);
    await writeFile(path, after);
  };

  await cp("dist", folder, { recursive: true });
  let server = await start();
  try {
    await logIn(page, `http://localhost:${port}/`);
    // This is the first visit, so no older version was here when the page opened.
    await waitUntilKept(page);
    await stop(server);

    await change(
      "index.html",
      /<html lang="en">/g,
      '<html lang="en" id="new">',
    );
    await change("service-worker.js", /version:"\w+"/g, 'version:"new"');
    server = await start();
    // What the browser does by itself when someone comes back to the app.
    await page.evaluate(async () => {
      await (await navigator.serviceWorker.ready).update();
    });
    await expect(page.getByText("A new version is ready")).toBeVisible();
    await expect(page.locator("html")).not.toHaveAttribute("id", "new");

    await page.getByRole("button", { name: "Reload" }).click();
    await expect(page.locator("html")).toHaveAttribute("id", "new");
    await expect(title(page, "Home")).toBeVisible();
    expect(await page.evaluate(() => caches.keys())).toEqual(["app-new"]);
  } finally {
    await stop(server);
    await rm(folder, { recursive: true, force: true });
  }
});
