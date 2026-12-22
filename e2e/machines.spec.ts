import type { Page } from "@playwright/test";
import type {
  App,
  DenState,
  Machine,
  MachineSystem,
  Operation,
} from "../src/core/types.ts";
import { expect, logIn, speakForDen, test, title } from "./app.ts";

const card = (page: Page, name: string) => page.getByRole("region", { name });
const question = (page: Page, name: string) =>
  page.getByRole("alertdialog", { name });
const ago = (days: number) =>
  new Date(Date.now() - days * 86_400_000).toISOString();

test("a machine joins, gets its updates, restarts and leaves again", async ({
  page,
  isMobile,
}) => {
  test.setTimeout(90_000);
  // The desktop and the phone run at the same time and share one den.
  const name = isMobile ? "Phone shed" : "Desktop shed";
  await logIn(page, "/machines");
  await page.getByRole("link", { name: "Add machine" }).click();
  await expect(title(page, "Add machine")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByLabel("Name")).toBeFocused();
  await page.keyboard.type(name);
  await page.keyboard.press("Enter");
  await expect(
    page.getByRole("button", { name: "Copy command" }),
  ).toBeFocused();
  await expect(page.getByText("Works once, until")).toBeVisible();
  await expect(page.getByText(`Waiting for ${name}`)).toBeVisible();

  await expect(page.getByText(`${name} has joined`)).toBeVisible({
    timeout: 20_000,
  });
  await expect(page.getByRole("link", { name: `Open ${name}` })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(title(page, name)).toBeFocused();

  const updates = card(page, "System updates");
  await expect(updates).toContainText("2 updates, 1 for security");
  await updates.getByRole("button", { name: "What gets updated" }).click();
  await expect(updates.getByText("openssl")).toBeVisible();
  const install = async () => {
    await updates.getByRole("button", { name: "Install updates" }).click();
    await question(page, `Install 2 updates on ${name}?`)
      .getByRole("button", { name: "Install updates" })
      .click();
  };
  await install();
  await expect(updates).toContainText(`Couldn't install updates on ${name}`);
  await expect(updates).toContainText("Another program is installing");
  await install();
  await expect(updates).toContainText("Installing 2 updates");
  await expect(
    page.getByRole("button", { name: "Restart machine" }),
  ).toBeDisabled();
  await expect(updates).toContainText("Up to date", { timeout: 15_000 });
  await expect(updates).toContainText(`Installed updates on ${name}`);

  const disks = card(page, "Disks");
  await disks.getByRole("button", { name: /nvme0n1/ }).click();
  await disks
    .getByRole("button", { name: "Start short test of nvme0n1" })
    .click();
  await expect(disks).toContainText("Testing");
  await expect(disks).toContainText("Short test passed", { timeout: 25_000 });

  const system = card(page, "System");
  await expect(system.first()).toContainText("Restart needed");
  await page.getByRole("button", { name: "Restart machine" }).click();
  await question(page, `Restart ${name}?`)
    .getByRole("button", { name: "Restart machine" })
    .click();
  await expect(page.getByText(`Restarting ${name}`).first()).toBeVisible();
  await expect(page.getByText(`${name} restarted in`)).toBeVisible({
    timeout: 20_000,
  });
  await expect(page.getByText("No restart needed")).toBeVisible();

  await page.getByRole("button", { name: "Remove machine" }).click();
  await question(page, `Remove ${name}?`)
    .getByRole("button", { name: "Remove machine" })
    .click();
  await expect(title(page, "Machines")).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText(`${name} removed`)).toBeVisible();
  await expect(page.getByRole("link", { name })).toHaveCount(0);

  await page.goto("/activity/history");
  await page.getByRole("button", { name: `${name} removed` }).click();
  await expect(page.getByRole("link", { name: `Open ${name}` })).toHaveCount(0);
});

test("a name that is taken is explained at the field", async ({ page }) => {
  await logIn(page, "/machines/add");
  const field = page.getByLabel("Name");
  await field.fill("garage server");
  await page.getByRole("button", { name: "Get command" }).click();
  await expect(page.getByRole("alert")).toContainText("already called");
  await expect(field).toBeFocused();
  await expect(field).toHaveAccessibleDescription(/already called/);
  await field.fill("garage server 2");
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a command can be renewed, and a reload keeps the name", async ({
  page,
}) => {
  let isOld = true;
  await page.route("**/api/machines/invite", (route) =>
    route.fulfill({
      json: {
        machineId: "attic",
        name: "Attic",
        command: `curl https://den.example.com/${isOld ? "old" : "new"}`,
        expiresAt: new Date(Date.now() + (isOld ? -1 : 60_000)).toISOString(),
        appsProblem: "Give SnakeDen's user in Komodo more rights.",
      },
    }),
  );
  await logIn(page, "/machines/add");
  await page.getByLabel("Name").fill("Attic");
  await page.getByRole("button", { name: "Get command" }).click();
  await expect(page.getByText("doesn't work anymore")).toBeVisible();
  await expect(page.getByText("example.com/old")).toHaveCount(0);
  isOld = false;
  await page.getByRole("button", { name: "Get new command" }).click();
  await expect(page.getByText("example.com/new")).toBeVisible();
  await expect(page.getByText("Attic won't be able to run apps")).toBeVisible();

  await page.getByRole("button", { name: "Change name" }).click();
  await expect(page.getByLabel("Name")).toBeFocused();
  await page.reload();
  await expect(page.getByLabel("Name")).toHaveValue("Attic");
  await page.getByRole("button", { name: "Get command" }).click();
  await expect(page.getByText("Waiting for Attic")).toBeVisible();
  await page.getByRole("main").getByRole("link", { name: "Machines" }).click();
  await expect(title(page, "Machines")).toBeVisible();
});

test("a machine from the list learns to show more", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, "It happens once, and both sizes share one den.");
  await logIn(page, "/machines/backup-server");
  await page
    .getByRole("link", { name: "Show disks and system updates" })
    .click();
  await expect(title(page, "Set up Backup server")).toBeFocused();
  await page.getByRole("button", { name: "Get command" }).click();
  await expect(page.getByText("Waiting for Backup server")).toBeVisible();
  await page
    .getByRole("link", { name: "Open Backup server" })
    .click({ timeout: 20_000 });
  await expect(card(page, "System updates")).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Show disks and system updates" }),
  ).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Remove machine" }),
  ).toHaveCount(0);
});

test("going back and a restart after which an app stays away", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, "Both sizes share one den.");
  test.setTimeout(60_000);
  await logIn(page, "/machines/garage-server");
  await expect(
    page.getByText("Stop Duplicati and Frigate first."),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Remove machine" }),
  ).toBeDisabled();

  const updates = card(page, "System updates");
  await expect(updates).toContainText("New version");
  await expect(updates).toContainText("Couldn't check for updates");
  await updates.getByRole("button", { name: "Check for updates" }).click();
  await expect(updates).toContainText("Checked just now");
  await expect(updates).not.toContainText("Couldn't check");
  await updates.getByRole("button", { name: "Go back" }).click();
  await question(page, "Go back to 2026-11-20 on Garage server?")
    .getByRole("button", { name: "Go back" })
    .click();
  await expect(updates).toContainText("Went back to the previous system");

  await page.getByRole("button", { name: "Restart machine" }).click();
  const restart = question(page, "Restart Garage server?");
  await expect(restart.getByRole("listitem")).toHaveText([
    /Duplicati/,
    /Frigate/,
  ]);
  await restart.getByRole("button", { name: "Restart machine" }).click();
  await expect(
    page.getByText("Garage server restarted, but Frigate didn't start").first(),
  ).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("Open the app to see why.")).toBeVisible();
  await expect(updates).toContainText("2026-12-04");
  await expect(page.getByText("Stop Duplicati first.")).toBeVisible();
  await page.getByRole("link", { name: /Frigate/ }).click();
  await page.getByRole("button", { name: "Start app" }).click();
  await expect(page.getByText("Frigate started in")).toBeVisible({
    timeout: 10_000,
  });
});

test("the search finds machines and the page that adds one", async ({
  page,
}) => {
  await logIn(page);
  await page.getByRole("button", { name: "Search" }).click();
  const search = page.getByPlaceholder("Search apps");
  await search.fill("garage");
  await page
    .getByRole("option", { name: "Garage server", exact: true })
    .click();
  await expect(title(page, "Garage server")).toBeVisible();
  await page.getByRole("button", { name: "Search" }).click();
  await search.fill("add machine");
  await page.getByRole("option", { name: "Add machine" }).click();
  await expect(title(page, "Add machine")).toBeVisible();
});

const system: MachineSystem = {
  name: "Debian GNU/Linux 13 (trixie)",
  bootId: "this-run",
  disks: [
    {
      id: "one",
      name: "sda",
      model: "A disk with a long name that its maker is proud of 0123456789",
      sizeBytes: 4e12,
      kind: "hdd",
      condition: "failing",
      problem: "It has 12 damaged sectors.",
      canTest: true,
    },
  ],
  fileSystems: [
    { path: "/", usage: { usedBytes: 1e11, totalBytes: 1e12 } },
    {
      path: "/usr",
      usage: { usedBytes: 1e9, totalBytes: 1e9 },
      readOnly: true,
    },
  ],
  updates: {
    id: "these",
    checkedAt: ago(1),
    count: 250,
    securityCount: 0,
    items: [{ name: "curl", from: "1", to: "2" }],
  },
  restartNeededSince: ago(2),
};
const shed: Machine = {
  id: "shed",
  name: "Shed",
  online: true,
  capabilities: ["apps"],
  cpuUse: 0.1,
  disks: [{ name: "Disk", usage: { usedBytes: 1, totalBytes: 2 } }],
  joined: true,
  system,
};
const sensor: App = {
  id: "shed/sensors",
  machineId: "shed",
  name: "Sensors",
  state: "running",
  services: [],
  links: [],
  updateAvailable: false,
  actions: ["stop"],
};

/** Opens the page of a machine that only this test knows. `show` changes the state. */
async function openShed(page: Page, state: Partial<DenState>) {
  const say = await speakForDen(page);
  await logIn(page, "/machines");
  const show = (more: Partial<DenState>) =>
    say("/api/events", "state", {
      alerts: [],
      apps: [sensor],
      operations: [],
      pools: [],
      vms: [],
      ...more,
    });
  await show(state);
  await page.getByRole("link", { name: "Shed" }).click();
  await expect(title(page, "Shed")).toBeVisible();
  return show;
}

test("the page that sets up a machine notices when it's done", async ({
  page,
}) => {
  await page.route("**/api/machines/invite", (route) =>
    route.fulfill({
      json: {
        machineId: "shed",
        name: "Shed",
        command: "curl https://den.example.com/",
        expiresAt: ago(-1),
      },
    }),
  );
  const { system: _, joined: _j, ...listed } = shed;
  const show = await openShed(page, {
    machines: [{ ...listed, canGetHelper: true }],
  });
  await page
    .getByRole("link", { name: "Show disks and system updates" })
    .click();
  await page.getByRole("button", { name: "Get command" }).click();
  await expect(page.getByText("Waiting for Shed")).toBeVisible();
  await show({ machines: [{ ...listed, system }] });
  await page.getByRole("link", { name: "Open Shed" }).click();
  await expect(card(page, "System updates")).toBeVisible();
});

test("a machine without apps can get them with another command", async ({
  page,
}) => {
  const show = await openShed(page, {
    machines: [{ ...shed, canGetApps: true }],
  });
  await page.getByRole("link", { name: "Set up apps" }).click();
  await expect(page.getByText("You can then run apps on it.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Get command" })).toBeVisible();
  await show({ machines: [{ ...shed }] });
  await expect(page.getByRole("link", { name: "Open Shed" })).toBeVisible();
});

test("requests carry what the person saw, and a refusal stays in the question", async ({
  page,
}) => {
  const sent: unknown[] = [];
  await page.route("**/api/machines/**", (route) => {
    sent.push(route.request().postDataJSON());
    return route.fulfill({
      status: 409,
      json: { problem: "Other apps run there by now." },
    });
  });
  const previous = { id: "older", name: "2026-11-20" };
  await openShed(page, {
    machines: [{ ...shed, system: { ...system, previous } }],
  });
  await expect(card(page, "In use")).toContainText("/usr (read-only)");
  await expect(card(page, "In use")).not.toContainText("Disk");
  await expect(card(page, "In use")).not.toContainText("full");
  await page.getByRole("button", { name: "What gets updated" }).click();
  await expect(page.getByText("And 249 more")).toBeVisible();

  for (const [button, title, action] of [
    ["Restart machine", "Restart Shed?", "Restart machine"],
    ["Install updates", "Install 250 updates on Shed?", "Install updates"],
    ["Go back", "Go back to 2026-11-20 on Shed?", "Go back"],
  ] as const) {
    await page.getByRole("button", { name: button }).click();
    const dialog = question(page, title);
    await dialog.getByRole("button", { name: action }).click();
    await expect(dialog.getByRole("alert")).toContainText("Other apps run");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole("button", { name: button })).toBeFocused();
  }
  expect(sent).toEqual([
    { id: "shed", seen: "this-run", apps: ["shed/sensors"] },
    { id: "shed", seen: "these" },
    { id: "shed", seen: "older" },
  ]);
});

test("while a machine is offline, its values stay and only removing works", async ({
  page,
}) => {
  await openShed(page, {
    machines: [{ ...shed, online: false }],
    alerts: [
      {
        id: "off",
        machineId: "shed",
        offline: true,
        source: "sample-apps",
        level: "critical",
        title: "Shed is offline",
        since: ago(2),
      },
    ],
  });
  for (const name of ["System updates", "Disks"]) {
    await expect(card(page, name)).toContainText("Last seen 2 days ago");
  }
  await page.getByRole("button", { name: /^sda/ }).click();
  await expect(page.getByText("It has 12 damaged sectors.")).toBeVisible();
  for (const name of [
    "Restart machine",
    "Install updates",
    "Check for updates",
    "Start short test of sda",
  ]) {
    await expect(page.getByRole("button", { name }), name).toBeDisabled();
  }
  await page.getByRole("button", { name: "Remove machine" }).click();
  await expect(question(page, "Remove Shed?")).toContainText(
    "sudo snakeden-helper leave",
  );
});

test("a machine whose program has been silent for long can be set up again", async ({
  page,
}) => {
  await openShed(page, { machines: [{ ...shed, canGetHelper: true }] });
  await page.getByRole("link", { name: "Set up again" }).click();
  await expect(title(page, "Set up Shed")).toBeFocused();
  await expect(page.getByText("Shed is set up")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Get command" })).toBeEnabled();
});

test("a machine can be thrown out while its apps run", async ({ page }) => {
  let isRefused = true;
  await page.route("**/api/machines/expel", (route) =>
    isRefused
      ? route.fulfill({ status: 502, json: { problem: "Try again." } })
      : route.fulfill({ json: { note: "Change the password of Komodo." } }),
  );
  const show = await openShed(page, { machines: [shed] });
  await expect(page.getByText("Stop Sensors first.")).toBeVisible();
  await page.getByRole("button", { name: "Remove it anyway" }).click();
  const dialog = question(page, "Remove Shed anyway?");
  await expect(dialog).toContainText("Its apps keep running");
  const remove = dialog.getByRole("button", { name: "Remove machine" });
  await remove.click();
  await expect(dialog.getByRole("alert")).toContainText("Try again.");
  isRefused = false;
  await remove.click();
  await expect(page.getByText("Shed removed")).toBeVisible();
  await expect(page.getByText("Change the password of Komodo.")).toBeVisible();
  await show({ machines: [], apps: [] });
  await expect(title(page, "Machines")).toBeVisible();
});

test("a disk that is too hot is marked, and comes before healthy ones", async ({
  page,
}) => {
  const disk = (id: string) => ({
    id,
    name: `disk-${id}`,
    sizeBytes: 4e12,
    kind: "hdd" as const,
    condition: "healthy" as const,
    temperatureC: 61,
  });
  const disks = [disk("cool"), disk("hot")];
  const alert = {
    id: "hot",
    machineId: "shed",
    diskId: "hot",
    source: "helper:shed",
    level: "warning" as const,
    title: "Disk disk-hot in Shed is too hot",
    text: "Make sure that the fans run.",
    since: ago(1),
  };
  const machine = { ...shed, system: { ...system, disks } };
  const show = await openShed(page, { machines: [machine], alerts: [alert] });
  const rows = card(page, "Disks").getByRole("button");
  await expect(rows).toHaveText([/disk-hot.*Too hot/, /disk-cool/]);
  await expect(rows.last()).not.toContainText("Too hot");
  // Nobody knows how hot it is in a machine that is off.
  await show({ machines: [{ ...machine, online: false }], alerts: [alert] });
  await expect(rows.first()).toContainText("disk-cool");
  await expect(card(page, "Disks")).not.toContainText("Too hot");
});

test("a machine that must not be changed says why", async ({ page }) => {
  const problem =
    "Nothing can be changed while two copies of Shed are running.";
  await openShed(page, {
    machines: [{ ...shed, system: { ...system, problem } }],
  });
  await expect(page.getByText(problem)).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Restart machine" }),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Check for updates" }),
  ).toBeEnabled();
});

test("a machine without disks and updates says so", async ({ page }) => {
  const bare = {
    ...system,
    disks: [],
    restartNeededSince: undefined,
    updates: undefined,
  };
  const show = await openShed(page, { machines: [{ ...shed, system: bare }] });
  await expect(page.getByText("No disks found")).toBeVisible();
  await expect(page.getByText("Not checked yet")).toBeVisible();
  await expect(page.getByText("No restart needed")).toBeVisible();
  const updates = { ...system.updates!, count: 0, items: [] };
  await show({ machines: [{ ...shed, system: { ...bare, updates } }] });
  await expect(page.getByText("Up to date")).toBeVisible();
  await expect(page.getByText("Checked yesterday")).toBeVisible();
});

test("a machine that restarts isn't reported as offline", async ({ page }) => {
  const restart: Operation = {
    id: "restart",
    action: "restart",
    title: "Restart Shed",
    target: { kind: "machine", id: "shed", name: "Shed" },
    status: "running",
    steps: [{ title: "Waiting until it's back", status: "running" }],
    startedAt: ago(0),
  };
  const show = await openShed(page, { machines: [shed] });
  await show({
    machines: [{ ...shed, online: false }],
    operations: [restart],
  });
  await expect(card(page, "System").first()).toContainText("Restarting Shed");
  await expect(page.getByText("Offline since")).toHaveCount(0);
  await expect(page.getByText("went offline")).toHaveCount(0);
  await expect(page.getByText("Shed is offline")).toHaveCount(0);
  await expect(page.getByText(/^Last seen/)).toHaveCount(0);
  await expect(card(page, "1 problem needs attention")).toHaveCount(0);
});

test("the pages of machines fit a small phone, with long names", async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile);
  await page.setViewportSize({ width: 320, height: 640 });
  const long = `Shed ${"behind-the-house".repeat(3)}`;
  await openShed(page, { machines: [{ ...shed, name: "Shed" }] });
  const extra = () =>
    page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  await page.getByRole("button", { name: /^sda/ }).click();
  await page.getByRole("button", { name: "What gets updated" }).click();
  expect(await extra()).toBeLessThanOrEqual(0);
  await page.route("**/api/machines/invite", (route) =>
    route.fulfill({
      json: {
        machineId: "long",
        name: long,
        command: `curl https://den.example.com/${"x".repeat(80)}`,
        expiresAt: ago(-1),
      },
    }),
  );
  await page.goto("/machines/add");
  await page.getByLabel("Name").fill(long);
  await page.getByRole("button", { name: "Get command" }).click();
  await expect(page.getByText(`Waiting for ${long}`)).toBeVisible();
  expect(await extra()).toBeLessThanOrEqual(0);
});
