import { expect, logIn, test, title } from "./app.ts";

test("an automation that can do harm asks first, and says why it failed", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, "Both sizes share one pretend homelab.");
  await logIn(page, "/automations");
  await expect(title(page, "Automations")).toBeVisible();
  const row = page.getByRole("listitem").filter({
    has: page.getByRole("button", { name: "Run Clean up old images" }),
  });
  await row.getByRole("button").click();
  const question = page.getByRole("alertdialog", {
    name: "Run Clean up old images?",
  });
  await question.getByRole("button", { name: "Cancel" }).click();
  await expect(question).toBeHidden();
  await expect(row).not.toContainText("Getting ready");

  await row.getByRole("button").click();
  await question.getByRole("button", { name: "Run automation" }).click();
  await expect(row).toContainText("Getting ready");
  await expect(row.getByRole("button")).toBeDisabled();
  await expect(row).toContainText("Failed just now", { timeout: 10_000 });
  await expect(row).toContainText("Workshop server is offline");
  // The row says it all, and a failure in a message would stay in the way until it is closed.
  await expect(page.getByLabel("Close message")).toHaveCount(0);
});

test("a harmless automation starts at once", async ({ page, isMobile }) => {
  test.skip(!isMobile, "Both sizes share one pretend homelab.");
  await logIn(page, "/automations");
  const row = page
    .getByRole("listitem")
    .filter({ has: page.getByRole("button", { name: "Run Test the backup" }) });
  await row.getByRole("button").click();
  await expect(row).toContainText("Getting ready");
  await expect(row).toContainText("Finished just now", { timeout: 10_000 });
});
