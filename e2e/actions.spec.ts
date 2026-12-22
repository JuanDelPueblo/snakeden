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
  await expect(page.getByText(`Stop ${name}`, { exact: true })).toBeVisible();
  // On the page itself, and in a message for whoever has gone elsewhere by now.
  await expect(page.getByText(`${name} stopped in`)).toBeVisible();
  await expect(
    page.getByText(`${name} stopped`, { exact: true }),
  ).toBeVisible();
});
