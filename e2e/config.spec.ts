import { expect, logIn, test, title } from "./app.ts";

test("config changes are looked at, agreed to and applied", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, "Both sizes share one pretend homelab.");
  await logIn(page);
  await page.getByRole("link", { name: "3 config changes" }).click();
  await expect(title(page, "Config changes")).toBeFocused();

  await page.getByRole("button", { name: /Jellyfin on Home server/ }).click();
  await expect(page.getByText("jellyfin/jellyfin:10.11.5")).toBeVisible();

  await page.getByRole("button", { name: "Apply changes" }).click();
  const question = page.getByRole("alertdialog", { name: "Apply 3 changes" });
  await expect(question.getByRole("list", { name: "Removes" })).toHaveText(
    "Old wiki on Cloud server",
  );
  await expect(question.getByRole("list", { name: "Adds" })).toHaveText(
    "Memos on Cloud server",
  );
  await question.getByRole("button", { name: "Apply changes" }).click();
  await expect(question).toBeHidden();

  await expect(page.getByText("Removing Old wiki")).toBeVisible({
    timeout: 10_000,
  });
  await expect(page.getByText("Nothing to apply")).toBeVisible();
  await expect(page.getByText("Checked just now")).toBeVisible();
  await expect(page.getByRole("link", { name: /config change/ })).toBeHidden();
});

test("the keyboard keeps its place while the config is checked", async ({
  page,
}) => {
  await logIn(page, "/config");
  const check = page.getByRole("button", { name: "Check for changes" });
  // Another test may be applying the changes right now, which takes a while.
  const patience = { timeout: 15_000 };
  await expect(check).toBeEnabled(patience);
  await check.focus();
  await page.keyboard.press("Enter");
  await expect(check).toBeDisabled();
  await expect(check).toBeEnabled(patience);
  await expect(check).toBeFocused();
});
