import { expect, logIn, speakForDen, test } from "./app.ts";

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
    shares.getByText("For sam, ada and kids, read only"),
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
