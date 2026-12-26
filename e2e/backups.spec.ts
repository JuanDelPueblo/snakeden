import { expect, logIn, speakForDen, test, title } from "./app.ts";

const patience = { timeout: 20_000 };

test("backups are found from the storage, run now, and can be stopped", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, "Both sizes share one pretend homelab.");
  await logIn(page, "/storage");
  await page.getByRole("link", { name: "Backups", exact: true }).click();
  await expect(title(page, "Backups")).toBeFocused();

  const usb = page.getByRole("region", { name: "USB disk of Home server" });
  await expect(usb).toContainText("Last plugged in 44 days ago.");
  await expect(usb.getByRole("button", { name: /^Back up/ })).toBeDisabled();

  const drive = page.getByRole("region", {
    name: "Google Drive of Home server",
  });
  const photos = page
    .getByRole("listitem")
    .filter({ hasText: "/mnt/tank/photos" });
  await expect(photos.getByText("Google Drive: Not included")).toBeVisible();
  await expect(
    photos.getByText(/^USB disk: /).filter({ visible: true }),
  ).toBeVisible();
  await expect(drive).toContainText(/Backed up \d+ hr ago/);
  await drive.getByRole("button", { name: /^Back up/ }).click();
  await expect(drive.getByText(/^Backing up selected data to/)).toBeVisible();
  await drive.getByRole("button", { name: /^Stop backup/ }).click();
  await expect(drive.getByText(/^Stopped backing up/)).toBeVisible();

  await drive.getByRole("button", { name: /^Back up/ }).click();
  await expect(drive.getByText(/^Backed up selected data to/)).toBeVisible(
    patience,
  );
  await drive.getByRole("button", { name: /^More for/ }).click();
  await page.getByRole("menuitem", { name: "Restore a sample" }).click();
  await expect(drive.getByRole("button", { name: /^Stop test/ })).toBeVisible();
  await expect(drive.getByText(/^Restored a sample from/)).toBeVisible(
    patience,
  );

  // What brings data back can't be stopped, so nothing offers that.
  await drive.getByRole("button", { name: /^More for/ }).click();
  await page.getByRole("menuitem", { name: "Restore missing apps" }).click();
  await page.getByRole("button", { name: "Restore apps" }).click();
  await expect(drive.getByText(/^Restoring missing apps/)).toBeVisible();
  await expect(drive.getByRole("button", { name: /^Stop/ })).toBeHidden();
  await expect(drive.getByText(/^Restored missing apps/)).toBeVisible(patience);
});

test("a copy on one disk does not hide a missing copy elsewhere", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/storage/backups");
  const targets = ["Disk", "Cloud"].map((name) => ({
    id: `home/${name}`,
    name,
    kind: "folder",
    problems: [],
  }));
  const photos = {
    id: "folder:/photos",
    kind: "folder",
    name: "/photos",
    copies: [
      { target: "Disk", at: new Date().toISOString() },
      { target: "Cloud" },
    ],
  };
  await say("/api/events", "state", {
    machines: [
      { id: "home", name: "Home", online: true, capabilities: ["storage"] },
    ],
    backups: [
      {
        id: "home",
        machineId: "home",
        hasPassword: true,
        targets,
        items: [photos],
        pools: [],
        disks: [],
      },
    ],
  });
  const row = page.getByRole("listitem").filter({ hasText: "/photos" });
  await expect(
    row.getByText("Cloud: No backup yet").filter({ visible: true }),
  ).toBeVisible();
  await expect(
    row.getByText("Disk: just now").filter({ visible: true }),
  ).toBeVisible();
});

test("an app gets its data back from a backup, after a question", async ({
  page,
  isMobile,
}) => {
  const [name, id] = isMobile ? ["Immich", "immich"] : ["Homebox", "homebox"];
  if (isMobile) await page.setViewportSize({ width: 568, height: 320 });
  await logIn(page, `/apps/home-server/${id}`);
  await page.getByRole("link", { name: "Restore data" }).click();
  await expect(title(page, `Backups of ${name}`)).toBeFocused();
  await expect(page.getByText("Couldn't look in USB disk")).toBeVisible();
  const list = page.getByRole("list", { name: `Backups of ${name}` });

  // One that misses something asks a second time.
  const incomplete = list
    .getByRole("listitem")
    .filter({ hasText: "Some files are missing" });
  await expect(
    incomplete.getByRole("link", { name: /Browse files/ }),
  ).toBeVisible();
  await incomplete.getByRole("button", { name: "Restore" }).click();
  const question = page.getByRole("alertdialog", { name: `Restore ${name}` });
  await expect(question).toContainText("Restore the saved app version");
  await expect(question).toContainText("replaces newer data on Home server");
  await expect(question).toContainText("Some files are missing");
  await expect(question).toContainText("Google Drive");
  const heading = await question.getByRole("heading").innerText();
  const date = heading.slice(`Restore ${name} from `.length, -1);
  expect(date).toMatch(/\d+:\d{2}:\d{2}/);
  await question.getByRole("button", { name: "Restore app" }).click();
  await expect(
    page.getByRole("button", { name: "Restore incomplete backup" }),
  ).toBeVisible(patience);
  await expect(
    page.getByRole("button", { name: "Restore incomplete backup" }),
  ).toBeInViewport();
  // The question is still there for whoever comes back later.
  await page.reload();
  await expect(page.getByText(/^3 files couldn't be read/)).toBeVisible();
  await page.getByRole("button", { name: "Restore incomplete backup" }).click();
  const again = page.getByRole("alertdialog", {
    name: "from an incomplete backup",
  });
  await expect(again).toContainText(date);
  await expect(again).toContainText("3 files couldn't be read");
  await expect(again).toContainText("Home server");
  await again
    .getByRole("button", { name: "Restore incomplete backup" })
    .click();
  await expect(page.getByText(`${name} restored`).first()).toBeVisible(
    patience,
  );

  const summary = page.getByRole("region", { name: "Restore", exact: true });
  await expect(summary).toContainText("Restored from an incomplete backup");
  await expect(summary).toContainText("3 files couldn't be read");
  await page.reload();
  await expect(summary).toContainText("3 files couldn't be read");
  await expect(
    summary.getByRole("button", { name: "Restore incomplete backup" }),
  ).toHaveCount(0);
  await page.goto(`/apps/home-server/${id}`);
  await expect(page.getByText("before a backup restore").first()).toBeVisible();
});

test("a single file is found in a backup and restored", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, "Both sizes share one pretend homelab.");
  await logIn(
    page,
    "/storage/backups/restore?machine=home-server&item=app:immich",
  );
  await page
    .getByRole("list", { name: "Backups of Immich" })
    .getByRole("link")
    .first()
    .click();
  await expect(title(page, "Immich")).toBeFocused();
  await page.getByRole("link", { name: "photos" }).click();
  await expect(title(page, "photos")).toBeFocused();
  await page.getByRole("link", { name: "2026" }).click();
  await page.getByRole("button", { name: "Restore IMG_2040.jpg" }).click();
  const question = page.getByRole("alertdialog", {
    name: "Restore IMG_2040.jpg?",
  });
  await expect(question).toContainText("under another name");
  await question.getByRole("button", { name: "Restore file" }).click();
  await expect(
    page.getByText(/^The copy is in IMG_2040.jpg.restored-/),
  ).toBeVisible(patience);
  // The page has said it already.
  await expect(page.getByText(/^Took/)).toHaveCount(0);
  // Back goes up one folder after the other.
  await page.goBack();
  await expect(title(page, "photos")).toBeVisible();
  await page.getByRole("link", { name: "Immich" }).click();
  await expect(title(page, "Immich")).toBeVisible();
});

test("the first place for backups needs a password and a sign-in that are saved", async ({
  page,
  isMobile,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const name = isMobile ? "Garage server" : "Cloud server";
  await logIn(page, "/storage/backups");
  await page.getByRole("link", { name: `Set up backups of ${name}` }).click();
  await expect(title(page, `Set up backups of ${name}`)).toBeFocused();
  const start = page.getByRole("button", { name: "Start backups" });
  await expect(start).toBeHidden();

  // A disk that somebody plugs in needs only the password.
  await page.getByText("USB disk", { exact: true }).click();
  await expect(page.getByText("Save this password")).toBeVisible();
  await expect(page.getByLabel("Paste the saved password")).toBeVisible();
  await expect(
    page.getByText("Keep a copy of your own files somewhere else"),
  ).toBeVisible();

  await page.getByText("Google Drive", { exact: true }).click();
  await expect(start).toBeDisabled();
  await page
    .getByLabel("Sign-in from rclone")
    .fill("[drive]\ntype = drive\ntoken = {}\n");
  await expect(page.getByText("Save the password and the sign-in")) //
    .toBeVisible();
  await page.getByRole("button", { name: "Copy both" }).click();
  const repeat = page.getByLabel("Paste the password and sign-in together");
  await repeat.fill("something else");
  await expect(
    page.getByText("Password doesn't match. Paste the full saved text."),
  ).toBeVisible();
  await expect(start).toBeDisabled();
  await repeat.fill(await page.locator("code.select-all").innerText());
  await expect(
    page.getByText("Sign-in missing. Paste the password and sign-in together."),
  ).toBeVisible();
  await expect(start).toBeDisabled();
  await repeat.fill("");
  await repeat.press("ControlOrMeta+v");
  await expect(start).toBeEnabled();
  await start.click();
  await expect(page.getByText("Saving it in Git")).toBeVisible();

  await expect(title(page, "Backups")).toBeVisible(patience);
  const part = page.getByRole("region", { name, exact: true });
  await expect(
    part
      .getByRole("region", { name: /^Google Drive/ })
      .getByRole("heading")
      .first(),
  ).toBeInViewport();
});

test("a mistake in the sign-in is explained, and nothing is lost", async ({
  page,
}) => {
  await logIn(page, "/storage/backups/add?machine=home-server");
  await page.getByText("Google Drive", { exact: true }).click();
  await page.getByLabel("Sign-in from rclone").fill("type = drive");
  await page.getByLabel("Name").fill("Second drive");
  // The machine has a password already.
  await expect(page.getByText("Save this password")).toBeHidden();
  await page.getByRole("button", { name: "Start backups" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "Paste the full rclone section for this destination",
  );
  // It says nothing about another kind.
  await page.getByText("Another pool", { exact: true }).click();
  await expect(page.getByRole("alert")).toBeHidden();
  await page.getByText("Google Drive", { exact: true }).click();
  await expect(page.getByLabel("Sign-in from rclone")).toHaveValue(
    "type = drive",
  );
  // The password is saved already, and the sign-in isn't.
  const signIn = "[drive]\ntype = drive\ntoken = {}\n";
  await page.getByLabel("Sign-in from rclone").fill(signIn);
  await expect(
    page.getByRole("heading", { name: "Save this sign-in" }),
  ).toBeVisible();
  const start = page.getByRole("button", { name: "Start backups" });
  await expect(start).toBeDisabled();
  await page.getByLabel("Paste the saved sign-in").fill(signIn);
  await expect(start).toBeEnabled();
  await page.getByRole("link", { name: "Backups", exact: true }).click();
  await expect(
    page.getByRole("alertdialog", { name: "Leave without setting this up?" }),
  ).toBeVisible();
});

test("backup actions fit on a narrow phone with one machine or several", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 568 });
  const say = await speakForDen(page);
  await logIn(page, "/storage/backups");
  const machine = {
    id: "one",
    name: "Home server",
    online: true,
    canChange: true,
    capabilities: ["storage"],
  };
  const empty = {
    id: "one",
    machineId: "one",
    hasPassword: false,
    targets: [],
    items: [],
    pools: [],
    disks: [],
  };
  const configured = {
    ...empty,
    items: [
      {
        id: "vm:dev",
        name: "dev",
        kind: "vm",
        copies: [{ target: "Another pool" }],
      },
    ],
  };
  await say("/api/events", "state", {
    machines: [machine],
    backups: [configured],
  });
  const selection = (name: string) =>
    page.getByRole("link", { name: `Choose folders and VMs on ${name}` });
  const add = page.getByRole("link", { name: "Add place for Home server" });
  await expect(add).toBeVisible();
  const first = (await selection("Home server").boundingBox())!;
  const second = (await add.boundingBox())!;
  expect(
    first.x + first.width <= second.x || first.y + first.height <= second.y,
  ).toBe(true);
  expect(second.x + second.width).toBeLessThanOrEqual(320);
  for (const source of [configured, empty]) {
    await say("/api/events", "state", {
      machines: [machine, { ...machine, id: "two", name: "Attic server" }],
      backups: [source, { ...empty, id: "two", machineId: "two" }],
    });
    const list = page.getByRole("list", {
      name: source === empty ? "Machines" : "Machines without backups",
      exact: true,
    });
    const row = list
      .getByRole("listitem")
      .filter({ has: selection("Attic server") });
    await expect(row).toBeVisible();
    const label = (await row
      .getByText("Attic server", { exact: true })
      .boundingBox())!;
    const link = (await selection("Attic server").boundingBox())!;
    expect(label.width).toBeGreaterThan(100);
    expect(link.x + link.width).toBeLessThanOrEqual(320);
    expect(label.y + label.height).toBeLessThanOrEqual(link.y);
  }
});

test("without any backups, the page says so and offers them", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/storage/backups");
  const machine = {
    ...{ id: "attic", name: "Attic", online: true, capabilities: ["storage"] },
  };
  const backups = {
    ...{ id: "attic", machineId: "attic", hasPassword: false },
    ...{ targets: [], items: [], pools: [], disks: [] },
  };
  await say("/api/events", "state", {
    machines: [machine],
    backups: [backups],
  });
  await expect(page.getByText("Nothing is backed up")).toBeVisible();
  await page.getByRole("link", { name: "Set up backups" }).click();
  await page.getByText("USB disk", { exact: true }).click();
  await expect(page.getByText("Plug the disk into Attic")).toBeVisible();
  await expect(
    page.getByText("Disks with exFAT, ext4 or XFS work"),
  ).toBeVisible();
});

test("the way back from the backups of an app leads to where somebody came from", async ({
  page,
}) => {
  const path = "/apps/home-server/jellyfin";
  const copies = title(page, "Backups of Jellyfin");
  const back = (name: string) =>
    page.getByRole("main").getByRole("link", { name, exact: true }).first();
  await logIn(page, path);
  await page.getByRole("link", { name: "Restore data" }).click();
  await expect(copies).toBeFocused();
  // Through a backup and a reload, it's still known.
  await page
    .getByRole("list", { name: "Backups of Jellyfin" })
    .getByRole("link")
    .first()
    .click();
  await page.reload();
  await back("Backups of Jellyfin").click();
  await expect(copies).toBeVisible();
  await back("Jellyfin").click();
  await expect(page).toHaveURL(new RegExp(`${path}$`));

  await page.goto("/storage/backups");
  await page.getByRole("link", { name: "Jellyfin" }).click();
  await expect(copies).toBeVisible();
  await page.reload();
  await back("Backups").click();
  await expect(title(page, "Backups")).toBeVisible();

  // An address for an app that is gone leads to the list.
  await page.goto(
    "/storage/backups/restore?machine=home-server&item=app:gone&from=app",
  );
  await expect(back("Backups")).toBeVisible();
});
