import { expect, logIn, test, title } from "./app.ts";

test("a VM starts from the list and restarts after a question", async ({
  page,
  isMobile,
}) => {
  const name = isMobile ? "Debian test" : "Windows 11";
  await logIn(page, "/vms");
  await page.getByRole("button", { name: `Start ${name}` }).press("Enter");
  await expect(page.getByText(`${name} started`)).toBeVisible();
  // The button is gone, and the keyboard keeps its place in the list.
  await expect(page.getByRole("link", { name })).toBeFocused();

  await page.getByRole("link", { name }).click();
  await expect(title(page, name)).toBeVisible();
  await page.getByRole("button", { name: "Restart VM" }).click();
  const question = page.getByRole("alertdialog", { name: `Restart ${name}?` });
  await question.getByRole("button", { name: "Cancel" }).click();
  await expect(question).toBeHidden();
  await page.getByRole("button", { name: "Restart VM" }).click();
  await question.getByRole("button", { name: "Restart VM" }).click();

  await expect(page.getByText("Shutting down")).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop VM" })).toBeDisabled();
  await expect(page.getByText(`${name} restarted in`)).toBeVisible({
    timeout: 10_000,
  });
  await expect(page.getByRole("button", { name: "Stop VM" })).toBeEnabled();
});

test("a VM that ignores the request says so on its page", async ({
  page,
  isMobile,
}) => {
  // Both sizes share one den, and a VM does one thing at a time.
  test.skip(isMobile);
  await logIn(page, "/vms/home-server/old-accounting");
  await page.getByRole("button", { name: "Stop VM" }).click();
  const question = page.getByRole("alertdialog", {
    name: "Stop Old accounting?",
  });
  await question.getByRole("button", { name: "Stop VM" }).click();
  await expect(question).toBeHidden();
  // The page may still show how the same request ended the last time that this test ran.
  await expect(page.getByRole("button", { name: "Stop VM" })).toBeDisabled();
  const state = page.getByRole("region", { name: "State" });
  await expect(state.getByText("Couldn't stop Old accounting")).toBeVisible();
  await expect(
    state.getByText(/is still running\. Shut it down/),
  ).toBeVisible();
  await expect(state.getByText("Running", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Stop VM" })).toBeEnabled();
});
