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
