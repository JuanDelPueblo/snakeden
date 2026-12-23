import type { ConfigSource } from "../src/core/types.ts";
import { expect, logIn, speakForDen, test, title } from "./app.ts";

test("config changes are looked at, agreed to and applied", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, "Both sizes share one pretend homelab.");
  test.slow();
  await logIn(page);
  await page.getByRole("link", { name: "6 config changes" }).click();
  await expect(title(page, "Config changes")).toBeFocused();

  await page
    .getByRole("button", { name: "Apply changes from Git for Cloud server" })
    .click();
  const question = page.getByRole("alertdialog", { name: "Apply 2 changes" });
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
  await expect(page.getByText("Checked just now").first()).toBeVisible();
  // What another machine has stays.
  await page.goto("/");
  await page.getByRole("link", { name: "4 config changes" }).click();

  // What Git has for the machine itself comes before its apps.
  await expect(page.getByText(/^Every day at 0?3:00.*The last/)).toBeVisible();
  await page
    .getByRole("button", { name: "Apply changes from Git for Home server" })
    .click();
  const next = page.getByRole("alertdialog", { name: "Apply 4 changes" });
  await expect(
    next.getByRole("list", { name: "On the machine itself" }),
  ).toContainText("Change the VM linux-testlinux-test restarts.");
  await next.getByRole("button", { name: "Apply changes" }).click();
  await expect(next).toBeHidden();
  await expect(page.getByText("Add the user grandma").first()).toBeVisible();
  await expect(page.getByText("Changing Jellyfin")).toBeVisible({
    timeout: 15_000,
  });
  await expect(page.getByText("Nothing to apply")).toHaveCount(2);
});

test("the keyboard keeps its place while the config is checked", async ({
  page,
}) => {
  await logIn(page, "/config");
  const check = page.getByRole("button", {
    name: "Check for changes in Git for Home server",
  });
  // Another test may be applying the changes right now, which takes a while.
  const patience = { timeout: 15_000 };
  await expect(check).toBeEnabled(patience);
  await check.focus();
  await page.keyboard.press("Enter");
  await expect(check).toBeDisabled();
  await expect(check).toBeEnabled(patience);
  await expect(check).toBeFocused();
});

test("a long question can be answered in a very short window", async ({
  page,
}) => {
  // A phone at 400% zoom.
  await page.setViewportSize({ width: 320, height: 256 });
  const say = await speakForDen(page);
  const source: ConfigSource = {
    id: "homelab",
    name: "homelab",
    changes: Array.from({ length: 15 }, (_, i) => ({
      id: `change-${i}`,
      kind: "add",
      title: `App ${i} on Home server`,
    })),
  };
  await page.route("**/api/config/apply", (route) =>
    route.fulfill({ status: 409, json: { problem: "Git has newer changes." } }),
  );
  await logIn(page, "/config");
  await say("/api/events", "state", { configSources: [source] });
  await page.getByRole("button", { name: "Apply changes" }).click();

  const question = page.getByRole("alertdialog", { name: "Apply 15 changes" });
  await question.getByRole("button", { name: "Apply changes" }).click();
  await expect(question.getByRole("alert")).toContainText("newer changes");
  for (const part of [
    question.getByRole("heading"),
    question.getByRole("button", { name: "Apply changes" }),
    question.getByRole("button", { name: "Cancel" }),
  ]) {
    await part.scrollIntoViewIfNeeded();
    await expect(part).toBeInViewport({ ratio: 1 });
  }
});

test("a screen reader hears one line as one line", async ({ page }) => {
  await logIn(page, "/config");
  const jellyfin = page.getByRole("button", { name: /^Jellyfin on/ });
  await expect(jellyfin).toHaveAccessibleName(/3 lines added.*1 line removed/);
});
