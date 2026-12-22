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
