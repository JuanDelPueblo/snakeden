import { expect, logIn, test, title } from "./app.ts";

test("a change shows its steps and then its result", async ({
  page,
  isMobile,
}) => {
  const name = isMobile ? "Navidrome" : "Audiobookshelf";
  await logIn(page, `/apps/home-server/${name.toLowerCase()}`);
  await expect(title(page, name)).toBeVisible();
  await page.getByRole("button", { name: "Stop app" }).click();
  const question = page.getByRole("alertdialog", { name: `Stop ${name}?` });
  await question.getByRole("button", { name: "Stop app" }).click();
  await expect(question).toBeHidden();
  await expect(
    page.getByText(`Stopping ${name}`, { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(`${name} stopped in`)).toBeVisible();

  // Whoever has gone elsewhere by then hears about it there.
  await page.getByRole("button", { name: "Start app" }).click();
  await page.getByRole("link", { name: "Apps" }).last().click();
  await expect(title(page, "Apps")).toBeVisible();
  await expect(page.getByText(`${name} started`)).toBeVisible();
});

test("a question doesn't wait forever for an answer that never comes", async ({
  page,
}) => {
  await page.clock.install();
  await page.route("**/api/apps/action", () => {});
  await logIn(page, "/apps/home-server/grafana");
  await page.getByRole("button", { name: "Restart app" }).click();
  const question = page.getByRole("alertdialog", { name: "Restart Grafana?" });
  const restart = question.getByRole("button", { name: "Restart app" });
  await restart.click();
  await expect(restart).toBeDisabled();
  await page.clock.fastForward(36_000);
  await expect(question.getByRole("alert")).toContainText("didn't answer");
  await question.getByRole("button", { name: "Cancel" }).click();
  await expect(question).toBeHidden();
});

test("changes that couldn't be loaded aren't passed off as none", async ({
  page,
}) => {
  await page.route("**/api/operations?*", (route) => route.abort());
  await logIn(page, "/apps/cloud-server/miniflux");
  const changes = page.getByRole("region", { name: "Recent changes" });
  await expect(changes).toContainText("The changes couldn't be loaded");
  await expect(changes).not.toContainText("No changes yet");
});

test("a connection that keeps dropping doesn't flicker, and the changes still load", async ({
  page,
}) => {
  test.slow();
  await logIn(page, "/apps/cloud-server/miniflux");
  // Each stream opens and ends right away, and the changes take longer than a stream lasts.
  await page.route("**/api/events", (route) =>
    route.fulfill({ contentType: "text/event-stream", body: ": hello\n\n" }),
  );
  await page.route("**/api/operations?*", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 3000));
    await route.abort();
  });
  await page.reload();
  const note = page.getByText(
    "Connection keeps dropping. Reload the page or restart your browser.",
  );
  await expect(note).toBeVisible({ timeout: 20_000 });
  const changes = page.getByRole("region", { name: "Recent changes" });
  await expect(changes).toContainText("The changes couldn't be loaded");

  // Whatever goes away or gets added here would be read out again.
  const bar = page.getByRole("status").filter({ has: note });
  await bar.evaluate((node) => {
    Object.assign(globalThis, { barChanges: 0 });
    new MutationObserver(() => {
      (globalThis as unknown as { barChanges: number }).barChanges += 1;
    }).observe(node, { subtree: true, childList: true, characterData: true });
  });
  await page.waitForTimeout(12_000);
  expect(
    await page.evaluate(
      () => (globalThis as unknown as { barChanges: number }).barChanges,
    ),
  ).toBe(0);
  await expect(note).toBeVisible();

  // A stream that lasts brings the changes, and after a while takes the bar away.
  await page.unroute("**/api/events");
  await page.unroute("**/api/operations?*");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(note).toBeHidden({ timeout: 15_000 });
  // Other tests change this app too, so only that they are there now counts.
  await expect(changes).not.toContainText("The changes couldn't be loaded");
});
