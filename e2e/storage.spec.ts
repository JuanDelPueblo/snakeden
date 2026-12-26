import type { Page } from "@playwright/test";
import type { Pool } from "../src/core/types.ts";
import { expect, logIn, openTab, speakForDen, test, title } from "./app.ts";

test("the machine Storage tab includes share problems and snapshot schedules", async ({
  page,
}) => {
  await logIn(page, "/machines/home-server/storage");
  const shares = page.getByRole("region", { name: "Shares on tank" });
  // The one that needs a hand comes first.
  await expect(
    shares.getByRole("heading", { name: "Shares on tank" }),
  ).toBeVisible();
  const scans = shares.getByRole("listitem").first();
  await expect(scans).toContainText("Scans");
  await expect(scans).toContainText(
    "The folder /mnt/tank/scans doesn't exist.",
  );
  await expect(scans.getByText("Off", { exact: true })).toBeVisible();
  await expect(
    shares.getByText("For sam and ada, read only for kids"),
  ).toBeVisible();

  const states = page.getByRole("region", { name: "Snapshots on tank" });
  await expect(
    states.getByText(/^Every day at 0?3:00.*Keep the last 28/),
  ).toBeVisible();
  await expect(
    states.getByRole("heading", { name: "Snapshots on tank" }),
  ).toBeVisible();
  await expect(states.getByText(/^Saved/).first()).toBeVisible();
});

test("a share problem opens the Shares section on its machine", async ({
  page,
}) => {
  await logIn(page, "/machines/home-server");
  await page.getByRole("button", { name: /^Show all/ }).click();
  await page
    .getByRole("link", { name: "Share Scans on Home server is off" })
    .click();
  await expect(page).toHaveURL(
    /\/machines\/home-server\/storage#share%20home-server\/share%20Scans$/,
  );
  const shares = page.getByRole("region", { name: "Shares on tank" });
  await expect(
    shares.getByRole("listitem").filter({ hasText: "Scans" }),
  ).toBeFocused();
  await expect(shares).toContainText(
    "The folder /mnt/tank/scans doesn't exist.",
  );
});

test("the machine says how its UPS is", async ({ page }) => {
  await logIn(page, "/machines/home-server/system");
  const ups = page.getByRole("region", { name: "UPS" });
  await expect(ups).toContainText("Runs on battery, 25 min left");
  await expect(ups).toContainText("power went off");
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
  const usb = page.getByRole("link", { name: "Pool · usb" });
  await expect(usb).toBeVisible();
  await expect(page.getByText("0 B")).toHaveCount(0);
  await usb.click();
  const pool = page.getByRole("region", { name: "usb" });
  await expect(pool).toBeFocused();
  await expect(pool).toContainText("Check that its disks are connected.");
  await expect(pool).not.toContainText("0 disks");
  await openTab(page, "Overview");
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
    await expect(
      page.getByRole("region", { name: "Shares on tank" }),
    ).toBeVisible({
      timeout: 8000,
    });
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
  await logIn(page, "/machines/home-server/storage");
  const shares = page.getByRole("region", { name: "Shares on tank" });
  await page.getByRole("link", { name: "Share a folder" }).click();
  await expect(title(page, "Share a folder")).toBeFocused();
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByLabel("Folder").fill("/mnt/tank/new");
  await expect(
    page.getByText("The machine makes this new folder."),
  ).toBeVisible();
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
  await page.getByLabel(`Rights of ${person}`).selectOption("Can only read");
  await saveWith(page, "Save share");
  await expect(row).toContainText(`For sam, read only for ${person}`);

  await shares.getByRole("link", { name }).click();
  await expect(page.getByLabel(`Rights of ${person}`)).toHaveValue("read");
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
    await expect(
      page.getByRole("region", { name: "Shares on tank" }),
    ).toBeVisible({
      timeout: 2000,
    });
  }).toPass(patience);
  await expect(shares.getByRole("link", { name })).toBeHidden(patience);
});

test("a folder over NFS says how Linux opens it", async ({
  page,
  isMobile,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await logIn(page, "/machines/home-server/storage");
  const shares = page.getByRole("region", { name: "Shares on fast" });
  await expect(shares).toContainText("NFS. For 192.0.2.20");
  await shares.getByRole("link", { name: "projects" }).click();
  await expect(page.getByLabel("Addresses")).toHaveValue("192.0.2.20");
  const mount = page.getByRole("region", { name: "Open the folder on Linux" });
  await expect(mount).toContainText(
    "192.0.2.10:/mnt/fast/projects /mnt/projects",
  );
  await mount.getByRole("button", { name: "Copy line" }).click();
  const copied = () => page.evaluate(() => navigator.clipboard.readText());
  await expect.poll(copied).toContain(",soft,");
  await mount
    .getByLabel("Open the folder after every start")
    .selectOption("On a server");
  await expect(mount).toContainText("x-systemd.mount-timeout=30s,hard 0 0");
  // Both sizes share one den.
  if (isMobile) return;

  // A machine does one thing at a time, and other tests change the same one.
  test.setTimeout(150_000);
  await page.goto("/storage/shares/add?machine=home-server");
  await page.getByText("NFS", { exact: true }).click();
  await page.getByLabel("Folder").fill("/mnt/tank/desk");
  await page.getByLabel("Addresses").fill("192.0.2.30, 100.64.0.7");
  await expect(async () => {
    const button = page.getByRole("button", { name: "Share folder" });
    const addresses = page.getByLabel("Addresses");
    if (await button.isEnabled()) {
      await addresses.fill("192.0.2.30, 100.64.0.7");
      await button.click({ timeout: 1000 });
      // Somebody who writes on meanwhile still gets to the one that was saved.
      await addresses.fill("192.0.2.99").catch(() => {});
    }
    // The page of the new one says how to go on.
    await expect(title(page, "desk settings")).toBeVisible({ timeout: 40_000 });
  }).toPass({ timeout: 120_000 });
  await expect(page.getByLabel("Addresses")).toHaveValue(
    "192.0.2.30, 100.64.0.7",
  );
  await expect(mount).toContainText("use the Tailscale address of Home server");
});

test("what takes space and each disk lead to their pages, and back", async ({
  page,
}) => {
  await logIn(page, "/storage");
  await page.getByRole("link", { name: "Pool · fast" }).click();
  const fast = page.getByRole("region", { name: "fast", exact: true });
  await fast.getByRole("link", { name: "Windows 11" }).click();
  await expect(title(page, "Windows 11")).toBeFocused();
  await page.getByRole("link", { name: "fast/vms/windows-11" }).click();
  await expect(title(page, "Home server")).toBeVisible();
  await expect(fast).toBeFocused();

  const tank = page.getByRole("region", { name: "tank", exact: true });
  await tank.getByRole("link", { name: "Photos" }).first().click();
  await expect(title(page, "Photos settings")).toBeFocused();
  await page.goBack();
  await expect(
    tank.getByRole("link", { name: "Photos" }).first(),
  ).toBeFocused();
  // The same link appears in the share list and the usage breakdown.
  const inShares = tank
    .getByRole("region", { name: "Shares on tank" })
    .getByRole("link", { name: "Photos" });
  await inShares.click();
  await expect(title(page, "Photos settings")).toBeFocused();
  await page.goBack();
  await expect(inShares).toBeFocused();
  // Nobody has a page about these.
  await expect(tank).toContainText("Computer backups");
  await expect(
    tank.getByRole("link", { name: "Computer backups" }),
  ).toBeHidden();

  // The whole row is the link, and the keyboard finds it too.
  await tank.getByRole("link", { name: "sdc" }).press("Enter");
  await expect(title(page, "Home server")).toBeVisible();
  const disk = page.getByRole("button", { name: /^sdc/ });
  await expect(disk).toBeInViewport();
  await expect(disk).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByRole("button", { name: /^sda/ })).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await page
    .getByRole("region", { name: "Disks" })
    .getByRole("link", { name: "tank", exact: true })
    .click();
  await expect(tank).toBeFocused();
});

test("old Storage bookmarks go straight to the right pool", async ({
  page,
}) => {
  await logIn(page, "/storage#home-server/tank");
  await expect(page).toHaveURL(
    /\/machines\/home-server\/storage#home-server\/tank$/,
  );
  await expect(
    page.getByRole("region", { name: "tank", exact: true }),
  ).toBeFocused();
});

test("a broken address opens the page all the same, and two old disks with one name are both there", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/storage#100%");
  await expect(title(page, "Storage")).toBeVisible();
  await page.getByRole("link", { name: "Pool · fast" }).click();
  const contents = [5e9, 3e9].map((bytes) => ({
    ...{ label: "Disk of dev", bytes, kind: "vms" as const },
  }));
  const pool: Pool = {
    ...{ id: "home-server/fast", machineId: "home-server", name: "fast" },
    ...{ condition: "healthy", toleratesFailures: 1, disks: [], contents },
    usage: { usedBytes: 8e9, totalBytes: 9e9 },
  };
  const fast = page.getByRole("region", { name: "fast", exact: true });
  for (const order of [contents, contents.toReversed(), contents]) {
    await say("/api/events", "state", {
      pools: [{ ...pool, contents: order }],
    });
    await expect(fast.getByText("Disk of dev")).toHaveCount(2);
  }

  await page.goto("/machines/home-server#100%");
  await expect(title(page, "Home server")).toBeVisible();
  await page.goto("/storage/backups#100%");
  await expect(title(page, "Backups")).toBeVisible();
});

test("a nearly full drive shows the same capacity in every view", async ({
  page,
}) => {
  for (const path of [
    "/",
    "/machines",
    "/storage",
    "/machines/garage-server/storage",
  ]) {
    await logIn(page, path);
    const capacity = "3.96 TB of 4 TB";
    await expect(page.getByText(capacity, { exact: true })).toBeVisible();
    if (path === "/" || path === "/machines") {
      await expect(
        page.getByRole("img", { name: "/srv/backups: 99% full, " + capacity }),
      ).toBeVisible();
    }
  }
});
