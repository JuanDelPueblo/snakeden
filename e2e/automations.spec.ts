import { expect, logIn, speakForDen, test, title } from "./app.ts";

test("an automation that can do harm asks first, and says why it failed", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, "Both sizes share one pretend homelab.");
  await logIn(page, "/automations");
  await expect(title(page, "Automations")).toBeVisible();
  const row = page.getByRole("listitem").filter({
    has: page.getByRole("button", { name: "Run now: Clean up old images" }),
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
  const row = page.getByRole("listitem").filter({
    has: page.getByRole("button", { name: "Run now: Test the backup" }),
  });
  await row.getByRole("button").click();
  await expect(row).toContainText("Getting ready");
  await expect(row).toContainText("Finished just now", { timeout: 10_000 });
});

test("a run that didn't start in time says so", async ({ page }) => {
  const say = await speakForDen(page);
  await logIn(page, "/automations");
  await say("/api/events", "state", {
    automations: [
      {
        id: "nightly",
        name: "Nightly backup",
        running: false,
        schedule: "Every day at 03:00",
        nextRunAt: new Date(Date.now() - 5 * 60 * 60_000).toISOString(),
      },
    ],
  });
  await expect(page.getByText("Was due 5 hr ago")).toBeVisible();
});

test("an automation says how it starts, shows its log and can be stopped", async ({
  page,
  isMobile,
}) => {
  await logIn(page, "/automations");
  const row = page.getByRole("listitem").filter({
    has: page.getByRole("heading", {
      name: isMobile ? "Look for new files" : "Build Linkding",
    }),
  });
  await expect(row).toContainText(
    isMobile ? "Nextcloud on Home server" : "Linkding on Cloud server",
  );
  await expect(row).toContainText(
    isMobile ? "Every day at" : "When example/linkding has a new version",
  );
  await expect(row).toContainText(isMobile ? "Took 50 sec" : "Took 4 min");
  const log = row.getByRole("region");
  await row.getByRole("button", { name: "Show log" }).click();
  await expect(log).toContainText(isMobile ? "18204" : "naming to local");
  await row.getByRole("button", { name: "Run now" }).click();
  // The log of now takes the place of the last one.
  await expect(log).toContainText(isMobile ? "user 1 out" : "#1 [internal]");
  await expect(log).not.toContainText(isMobile ? "18204" : "naming to local");
  await row.getByRole("button", { name: "Stop" }).click();
  await expect(row).toContainText("Stopped just now", { timeout: 10_000 });
  await expect(row.getByRole("button", { name: "Run now" })).toBeEnabled();
  await row.getByRole("button", { name: "Hide log" }).click();
  await expect(log).toBeHidden();
});
