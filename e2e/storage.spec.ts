import type { Page } from "@playwright/test";
import { expect, logIn, speakForDen, test, title } from "./app.ts";

test("the shares and earlier states of a machine are below its pools", async ({
  page,
}) => {
  await logIn(page, "/storage");
  const shares = page.getByRole("region", { name: "Shares" });
  // The one that needs a hand comes first.
  const scans = shares.getByRole("listitem").first();
  await expect(scans).toContainText("Scans");
  await expect(scans).toContainText(
    "The folder /mnt/tank/scans doesn't exist.",
  );
  await expect(scans.getByText("Off", { exact: true })).toBeVisible();
  await expect(
    shares.getByText("For sam and ada, read only for kids"),
  ).toBeVisible();

  const states = page.getByRole("region", { name: "Earlier states" });
  await expect(
    states.getByText(/^Every day at 0?3:00.*The last 28 stay/),
  ).toBeVisible();
  await expect(states.getByText(/^Saved/).first()).toBeVisible();
});

test("a share that is off leads from Home to the storage", async ({ page }) => {
  await logIn(page, "/machines/home-server");
  await page
    .getByRole("link", { name: "Share Scans on Home server is off" })
    .click();
  await expect(page).toHaveURL(/\/storage$/);
});

test("the machine says how its UPS is", async ({ page }) => {
  await logIn(page, "/machines/home-server");
  const ups = page.getByRole("region", { name: "UPS" });
  await expect(ups).toContainText("Runs on battery, power went off");
  await expect(ups).toContainText("25 min");
});

test("a pool that is missing and a change that failed say what to do", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/storage");
  const machine = {
    ...{ id: "attic", name: "Attic", online: true, capabilities: ["storage"] },
    failedChanges: {
      at: new Date().toISOString(),
      changes: [
        {
          title: "Change the network",
          problem:
            "SnakeDen can't be reached with the new settings. The old settings are back.",
        },
      ],
    },
  };
  await say("/api/events", "state", {
    machines: [machine],
    ...{ shares: [], snapshots: [] },
    pools: [
      {
        ...{ id: "attic/usb", machineId: "attic", name: "usb" },
        ...{ condition: "failed", problem: "Pool usb is missing" },
        advice: "Check that its disks are connected.",
        usage: { usedBytes: 0, totalBytes: 0 },
        ...{ toleratesFailures: 0, disks: [], contents: [] },
      },
    ],
  });
  const pool = page.getByRole("region", { name: "usb" });
  await expect(pool).toContainText("Check that its disks are connected.");
  await expect(pool).not.toContainText("0 disks");
  await pool.getByRole("link", { name: "Attic" }).click();
  await expect(
    page.getByText('"Change the network" didn\'t work'),
  ).toBeVisible();
  await expect(page.getByText("The old settings are back.")).toBeVisible();
});

/** Another test may change the same machine right now, and then the page says so. */
async function saveWith(page: Page, name: string) {
  await expect(async () => {
    const button = page.getByRole("button", { name });
    if (await button.isEnabled({ timeout: 500 }).catch(() => false)) {
      await button.click({ timeout: 1000 });
    }
    await expect(title(page, "Storage")).toBeVisible({ timeout: 8000 });
  }).toPass({ timeout: 40_000 });
}

test("a folder is shared, changed and taken back", async ({
  page,
  isMobile,
}) => {
  const name = "Desk share";
  // Both sizes share one den, and a machine does one thing at a time.
  test.skip(isMobile);
  const person = "kim";
  const patience = { timeout: 20_000 };
  test.setTimeout(60_000);
  await logIn(page, "/storage");
  const shares = page.getByRole("region", { name: "Shares" });
  await shares.getByRole("link", { name: "Share a folder" }).click();
  await expect(title(page, "Share a folder")).toBeFocused();
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByLabel("Folder").fill("/mnt/tank/new");
  await expect(page.getByText("This folder is new.")).toBeVisible();
  const save = page.getByRole("button", { name: "Share folder" });
  await expect(save).toBeDisabled();
  await page.getByLabel("Another person").fill("Not a name");
  const add = page.getByRole("button", { name: "Add person" });
  await expect(add).toBeDisabled();
  await page.getByLabel("Another person").fill(person);
  await add.click();
  await page.getByRole("checkbox", { name: "sam" }).check();
  await page.getByLabel(`Password for ${person}`).fill("correct horse");

  // Whoever leaves now is asked first.
  await page.getByRole("link", { name: "Storage" }).first().click();
  const leave = page.getByRole("alertdialog", {
    name: "Leave without saving?",
  });
  await leave.getByRole("button", { name: "Cancel" }).click();
  await saveWith(page, "Share folder");
  // The rest hides behind "Show all" when there are many.
  await expect(shares.getByRole("link", { name })).toBeVisible();
  await expect(shares).toContainText(`For sam and ${person}`);

  await shares.getByRole("link", { name }).click();
  await expect(page.getByRole("checkbox", { name: person })).toBeChecked();
  const row = shares.getByRole("listitem").filter({ hasText: name });
  await page.getByLabel(`What ${person} can do`).selectOption("Can only read");
  await saveWith(page, "Save share");
  await expect(row).toContainText(`For sam, read only for ${person}`);

  await shares.getByRole("link", { name }).click();
  await expect(page.getByLabel(`What ${person} can do`)).toHaveValue("read");
  await page.getByRole("checkbox", { name: "sam" }).uncheck();
  await saveWith(page, "Save share");
  await expect(row).toContainText(`For ${person}, read only`);

  await shares.getByRole("link", { name }).click();
  await page.getByRole("button", { name: "Remove share" }).click();
  const question = page.getByRole("alertdialog", { name: `share ${name}?` });
  await expect(question).toContainText("Its files stay.");
  await expect(async () => {
    const button = question.getByRole("button", { name: "Remove share" });
    if (await button.isVisible()) await button.click({ timeout: 1000 });
    await expect(title(page, "Storage")).toBeVisible({ timeout: 2000 });
  }).toPass(patience);
  await expect(shares.getByRole("link", { name })).toBeHidden(patience);
});
