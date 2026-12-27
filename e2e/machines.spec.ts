import type { Page } from "@playwright/test";
import type {
  Alert,
  App,
  Connection,
  DenState,
  Machine,
  MachineSystem,
  Operation,
  Vm,
} from "../src/core/types.ts";
import { expect, logIn, openTab, speakForDen, test, title } from "./app.ts";

const card = (page: Page, name: string) => page.getByRole("region", { name });
const question = (page: Page, name: string | RegExp) =>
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

  await openTab(page, "System");
  const systemCard = card(page, "System").first();
  const updates = card(page, "System updates");
  await expect(systemCard).toContainText("Update available");
  await expect(systemCard).toContainText("downloads by itself at night");
  await systemCard.getByRole("button", { name: "Download update" }).click();
  await expect(updates).toContainText("Downloading the new version");
  await expect(
    systemCard.getByRole("button", { name: "Restart machine" }),
  ).toBeDisabled();
  await expect(updates).toContainText(`Downloaded the update for ${name}`, {
    timeout: 15_000,
  });
  await expect(systemCard).toContainText("Update ready to install");
  await expect(page.getByText("No restart needed")).toHaveCount(0);

  await openTab(page, "Storage");
  const disks = card(page, "System disk");
  await disks.getByRole("button", { name: /nvme0n1/ }).click();
  await disks
    .getByRole("button", { name: "Start short test of nvme0n1" })
    .click();
  await expect(disks).toContainText("Testing");
  await expect(disks).toContainText("Short test passed", { timeout: 25_000 });
  await openTab(page, "System");

  await systemCard
    .getByRole("button", { name: "Install update and restart" })
    .click();
  await question(page, `update on ${name}?`)
    .getByRole("button", { name: "Install update and restart" })
    .click();
  await expect(
    page.getByText(`Updating and restarting ${name}`).first(),
  ).toBeVisible();
  await expect(page.getByText(`${name} updated and restarted in`)).toBeVisible({
    timeout: 20_000,
  });
  await expect(page.getByText("No restart needed")).toBeVisible();
  await expect(updates).toContainText("Up to date");
  await updates.getByRole("button", { name: "Older versions" }).click();
  await expect(updates.getByRole("listitem").nth(1)).toContainText(
    "Still on this machine",
  );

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

  await page.getByRole("button", { name: "Change name" }).click();
  await expect(page.getByLabel("Name")).toBeFocused();
  await page.reload();
  await expect(page.getByLabel("Name")).toHaveValue("Attic");
  await page.getByRole("button", { name: "Get command" }).click();
  await expect(page.getByText("Waiting for Attic")).toBeVisible();
  await page.getByRole("main").getByRole("link", { name: "Machines" }).click();
  await expect(title(page, "Machines")).toBeVisible();
});

test("going back and a restart after which an app stays away", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, "Both sizes share one den.");
  test.setTimeout(60_000);
  await logIn(page, "/machines/garage-server/system");
  await expect(
    page.getByText("Stop Duplicati and Frigate first."),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Remove machine" }),
  ).toBeDisabled();

  const systemCard = card(page, "System").first();
  const updates = card(page, "System updates");
  await expect(systemCard).toContainText("Update available");
  await expect(updates).toContainText("Couldn't check for updates");
  await updates.getByRole("button", { name: "Check for updates" }).click();
  await expect(updates).toContainText("Checked just now");
  await expect(updates).not.toContainText("Couldn't check");
  await updates.getByRole("button", { name: "Older versions" }).click();
  await updates
    .getByRole("listitem")
    .filter({ hasText: "Still on this machine" })
    .getByRole("button", { name: /^Go back to/ })
    .last()
    .click();
  await question(page, /^Go back to the version of .* on Garage server\?/)
    .getByRole("button", { name: "Go back" })
    .click();
  await expect(updates).toContainText("Went back to an older system");
  await expect(systemCard).toContainText("Updates are paused");

  await systemCard.getByRole("button", { name: "Restart machine" }).click();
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
  await expect(systemCard).toContainText(
    /At the version of .* The newest is of/,
  );
  await expect(page.getByText("Stop Duplicati first.")).toBeVisible();
  await openTab(page, "Overview");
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
  name: "AlmaLinux 10.3",
  bootId: "this-run",
  disks: [
    {
      id: "one",
      name: "sda",
      model: "A disk with a long name that its maker is proud of 0123456789",
      sizeBytes: 4e12,
      kind: "hdd",
      condition: "failing",
      problem: "12 damaged sectors.",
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
    checkedAt: ago(1),
    available: { id: "next", from: "20261204", to: "20261218" },
  },
  restartNeededSince: ago(2),
};
const shed: Machine = {
  id: "shed",
  name: "Shed",
  online: true,
  capabilities: ["apps"],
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
async function openShed(
  page: Page,
  state: Partial<DenState>,
  tab?: "Storage" | "System",
) {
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
  if (tab) await openTab(page, tab);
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
  const { system: _, ...silent } = shed;
  const show = await openShed(page, {
    machines: [{ ...silent, canSetUpAgain: true }],
  });
  await openTab(page, "System");
  await page.getByRole("link", { name: "Set up again" }).click();
  await page.getByRole("button", { name: "Get command" }).click();
  await expect(page.getByText("Waiting for Shed")).toBeVisible();
  await show({ machines: [shed] });
  await page.getByRole("link", { name: "Open Shed" }).click();
  await openTab(page, "System");
  await expect(card(page, "System updates")).toBeVisible();
});

test("a machine without apps offers to install one", async ({ page }) => {
  const machine = { ...shed, capabilities: ["apps" as const] };
  const show = await openShed(page, { machines: [machine], apps: [] });
  const install = card(page, "Apps").getByRole("link", { name: "Install app" });
  await expect(install).toHaveAttribute("href", "/install");
  await show({ machines: [{ ...machine, online: false }], apps: [] });
  await expect(install).toBeHidden();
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
  const previous = { id: "older", name: "20261120" };
  await openShed(page, {
    machines: [{ ...shed, system: { ...system, previous } }],
    // An app that failed to start is a reason to go back while the check is still running.
    operations: [
      {
        id: "checking",
        action: "check",
        title: "Check the apps on Shed",
        target: { kind: "machine", id: "shed", name: "Shed" },
        status: "running",
        steps: [],
        startedAt: ago(0),
      },
    ],
  });
  await expect(card(page, "In use")).toContainText("/usr (read-only)");
  await expect(card(page, "In use")).not.toContainText("full");
  await openTab(page, "System");
  await page.getByRole("button", { name: "Older versions" }).click();
  for (const [button, title, action] of [
    ["Restart machine", "Restart Shed?", "Restart machine"],
    [
      "Go back to November 20, 2026",
      "Go back to the version of November 20, 2026 on Shed?",
      "Go back",
    ],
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
    { id: "shed", seen: "older" },
  ]);
});

test("an offline machine links to its connection test in Settings", async ({
  page,
}) => {
  await openShed(page, {
    machines: [{ ...shed, online: false, offlineSince: ago(2) }],
  });
  const link = page.getByRole("link", {
    name: "Check connection",
  });
  await expect(link).toHaveAttribute(
    "href",
    "/settings/connections/machine/shed",
  );
  await expect(link).toBeVisible();
});

test("machine rings name their parts in forced colors", async ({ page }) => {
  await page.emulateMedia({ forcedColors: "active" });
  const say = await speakForDen(page);
  await logIn(page, "/machines");
  await say("/api/events", "state", {
    alerts: [],
    apps: [],
    operations: [],
    pools: [],
    vms: [],
    loads: [],
    pastLoads: [],
    machines: [
      {
        ...shed,
        system: {
          ...system,
          fileSystems: [
            {
              path: "/",
              usage: { usedBytes: 40e9, totalBytes: 100e9 },
              appBytes: 30e9,
            },
          ],
        },
      },
    ],
  });
  const cardOfShed = page.getByRole("region", { name: "Shed" });
  await expect(
    cardOfShed.getByRole("listitem").filter({ hasText: /^Apps\s+30\s+GB$/ }),
  ).toBeVisible();
  await expect(
    cardOfShed.getByRole("listitem").filter({ hasText: /^System\s+10\s+GB$/ }),
  ).toBeVisible();
});

test("while a machine is offline, its values stay and only removing works", async ({
  page,
}) => {
  await openShed(page, {
    machines: [{ ...shed, online: false, offlineSince: ago(2) }],
  });
  await openTab(page, "Storage");
  await expect(card(page, "Unmatched disks")).toContainText(
    "Last seen 2 days ago",
  );
  await page.getByRole("button", { name: /^sda/ }).click();
  await expect(page.getByText("12 damaged sectors.")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Start short test of sda" }),
  ).toBeDisabled();
  await openTab(page, "System");
  await expect(card(page, "System").first()).toContainText(
    "Last seen 2 days ago",
  );
  for (const name of [
    "Restart machine",
    "Download update",
    "Check for updates",
  ]) {
    await expect(page.getByRole("button", { name }), name).toBeDisabled();
  }
  await page.getByRole("button", { name: "Remove machine" }).click();
  await expect(question(page, "Remove Shed?")).toContainText(
    "Its apps and their data stay on it",
  );
});

test("a machine whose program has been silent for long can be set up again", async ({
  page,
}) => {
  await openShed(
    page,
    { machines: [{ ...shed, canSetUpAgain: true }] },
    "System",
  );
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
      : route.fulfill({ status: 204 }),
  );
  // Another one that has never answered doesn't keep this one on screen.
  const other: Connection = {
    ...{ id: "agent:other", name: "Other", state: "connecting" },
  };
  const show = await openShed(
    page,
    { machines: [shed], connections: [other] },
    "System",
  );
  await expect(page.getByText("Stop Sensors first.")).toBeVisible();
  await page.getByRole("button", { name: "Remove it anyway" }).click();
  const dialog = question(page, "Remove Shed anyway?");
  await expect(dialog).toContainText("Its apps keep running");
  // What is left to do can wait until the machine is gone.
  await expect(dialog).not.toContainText("tokens");
  const remove = dialog.getByRole("button", { name: "Remove machine" });
  await remove.click();
  await expect(dialog.getByRole("alert")).toContainText("Try again.");
  isRefused = false;
  await remove.click();
  await expect(page.getByText("Shed removed")).toBeVisible();
  await expect(page.getByText("After removing Shed")).toHaveCount(0);
  await show({ machines: [], apps: [] });
  await expect(title(page, "Machines")).toBeVisible();
  const command = page.getByText("sudo snakeden leave");
  await expect(command).toBeVisible();
  await expect(page.getByText("replace its tokens for GitHub")).toBeVisible();
  await expect(page.getByText("the session key of this den")).toHaveCount(0);

  // Reading it takes longer than one visit, and a new password ends the session.
  await page.context().clearCookies();
  await page.getByRole("link", { name: "Add machine" }).click();
  await page.getByLabel("Name").fill("Attic");
  await page.getByRole("button", { name: "Get command" }).click();
  await expect(title(page, "Log in to SnakeDen")).toBeVisible();
  await logIn(page, "/machines");
  await show({ machines: [], apps: [] });
  await expect(command).toBeVisible();
  const hide = page.getByRole("button", { name: "Hide note about Shed" });
  await hide.press("Enter");
  await expect(command).toBeHidden();
  await expect(title(page, "Machines")).toBeFocused();
});

test("a note about a removed machine never comes from another time", async ({
  page,
}) => {
  await page.route("**/api/machines/remove", (route) =>
    route.fulfill({ status: 204 }),
  );
  const removal = {
    ...{ id: "9", title: "Remove Shed", action: "remove", steps: [] },
    ...{ target: { kind: "machine", id: "shed", name: "Shed" } },
    ...{ status: "succeeded", startedAt: ago(0), finishedAt: ago(0) },
  } as unknown as Operation;
  const show = await openShed(page, {
    machines: [{ ...shed, online: false, offlineSince: ago(2) }],
    apps: [],
  });
  const remove = async () => {
    await openTab(page, "System");
    await page.getByRole("button", { name: "Remove machine" }).click();
    await question(page, "Remove Shed?")
      .getByRole("button", { name: "Remove machine" })
      .click();
    await expect(question(page, "Remove Shed?")).toBeHidden();
    await show({ machines: [], apps: [], operations: [removal] });
    await expect(title(page, "Machines")).toBeVisible();
  };
  const note = page.getByText("After removing Shed");
  await remove();
  await expect(note).toBeVisible();
  // Added again, and removed while it answers: its program goes too.
  await show({ machines: [shed], apps: [], operations: [] });
  await expect(note).toBeHidden();
  await page.getByRole("link", { name: "Shed" }).click();
  await remove();
  await expect(note).toBeHidden();
});

test("the advice comes also when the browser keeps nothing", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Storage.prototype.setItem = () => {
      throw new DOMException("Full", "QuotaExceededError");
    };
  });
  await page.route("**/api/machines/expel", (route) =>
    route.fulfill({ status: 204 }),
  );
  // A home den that has never started is no app yet, and goes too.
  const home = {
    ...{ url: "https://home.den.example.com", appId: "shed/home-den" },
    ...{ machineId: "shed", connected: false, machines: [] },
  };
  const show = await openShed(page, {
    machines: [shed],
    dens: { role: "main", home },
  });
  await show({ apps: [], dens: { role: "main", home }, machines: [shed] });
  await openTab(page, "System");
  await page.getByRole("button", { name: "Remove machine" }).click();
  await expect(question(page, "Remove Shed?")).toContainText(
    "The home den on it goes too.",
  );
  await page.keyboard.press("Escape");
  await show({ dens: { role: "main", home }, machines: [shed] });
  await page.getByRole("button", { name: "Remove it anyway" }).click();
  await question(page, "Remove Shed anyway?")
    .getByRole("button", { name: "Remove machine" })
    .click();
  await show({ machines: [], apps: [] });
  await expect(page.getByText("sudo snakeden leave")).toBeVisible();
  await expect(page.getByText("the session key of this den")).toBeVisible();
});

test("a disk that its pool has given up is called the same as in the storage", async ({
  page,
}) => {
  const disk = (name: string, condition: "healthy" | "failing") => ({
    ...{ id: name, name, sizeBytes: 4e12, kind: "hdd" as const, condition },
  });
  const disks = [
    ...[disk("good", "healthy"), disk("worn", "failing")],
    disk("lost", "healthy"),
  ];
  const inPool = (name: string, condition: "healthy" | "failed") => ({
    ...{ name, sizeBytes: 4e12, kind: "hdd" as const, condition },
  });
  const pool = {
    ...{ id: "shed/tank", machineId: "shed", name: "tank" },
    ...{ condition: "degraded" as const, toleratesFailures: 0, contents: [] },
    usage: { usedBytes: 1e12, totalBytes: 4e12 },
    disks: [inPool("lost", "failed"), inPool("worn", "healthy")],
  };
  // One with the same name in another machine is another one.
  const other = {
    ...{ ...pool, id: "attic/tank", machineId: "attic" },
    disks: [inPool("good", "failed")],
  };
  await openShed(page, {
    machines: [{ ...shed, system: { ...system, disks } }],
    pools: [pool, other],
  });
  await openTab(page, "Storage");
  const tank = card(page, "tank");
  await expect(tank.getByRole("button")).toHaveText([
    /lost.*Failed/,
    /worn.*Failing/,
  ]);
  const remaining = card(page, "Unmatched disks").getByRole("button");
  await expect(remaining).toHaveText(/good.*Healthy/);
  await tank.getByRole("button", { name: /^lost/ }).click();
  await expect(tank).toContainText("Pool tank has stopped using it.");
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
    id: "agent:shed/hot/hot",
    machineId: "shed",
    diskId: "hot",
    source: "agent:shed",
    level: "warning" as const,
    title: "Disk disk-hot in Shed is too hot",
    since: ago(1),
  };
  const machine = { ...shed, system: { ...system, disks } };
  const show = await openShed(
    page,
    { machines: [machine], alerts: [alert] },
    "Storage",
  );
  const rows = card(page, "Unmatched disks").getByRole("button");
  await expect(rows).toHaveText([/disk-hot.*Too hot/, /disk-cool/]);
  await expect(rows.last()).not.toContainText("Too hot");
  // Nobody knows how hot it is in a machine that is off.
  await show({ machines: [{ ...machine, online: false }], alerts: [alert] });
  await expect(rows.first()).toContainText("disk-cool");
  await expect(card(page, "Unmatched disks")).not.toContainText("Too hot");
});

test("an update that waits says what it's good for and what went wrong", async ({
  page,
}) => {
  const available = { ...system.updates!.available!, isDownloaded: true };
  const withUpdates = (updates: MachineSystem["updates"]) => ({
    machines: [{ ...shed, system: { ...system, updates } }],
  });
  const show = await openShed(
    page,
    withUpdates({ available: { ...available, isUrgent: true } }),
    "System",
  );
  const systemCard = card(page, "System").first();
  const updates = card(page, "System updates");
  await expect(systemCard).toContainText("Security update ready to install");
  await expect(systemCard).toContainText("closes a serious security hole");
  await expect(systemCard).not.toContainText("No restart needed");
  const sent: unknown[] = [];
  await page.route("**/api/machines/restart", (route) => {
    sent.push(route.request().postDataJSON());
    return route.fulfill({ status: 409, json: { problem: "Not now." } });
  });
  await systemCard
    .getByRole("button", { name: "Install update and restart" })
    .click();
  const restart = question(
    page,
    "Install the December 18, 2026 update on Shed?",
  );
  await expect(restart.getByRole("listitem")).toHaveText([/Sensors/]);
  await restart
    .getByRole("button", { name: "Install update and restart" })
    .click();
  await expect(restart.getByRole("alert")).toContainText("Not now.");
  await restart.getByRole("button", { name: "Cancel" }).click();

  await systemCard
    .getByRole("button", { name: "Restart without updating" })
    .click();
  const plain = question(page, "Restart Shed without updating?");
  await expect(plain).toContainText(
    "The downloaded update won't be installed.",
  );
  await expect(plain.getByRole("listitem")).toHaveText([/Sensors/]);
  await plain.getByRole("button", { name: "Restart without updating" }).click();
  await expect(plain.getByRole("alert")).toContainText("Not now.");
  await plain.getByRole("button", { name: "Cancel" }).click();
  expect(sent).toEqual([
    { id: "shed", seen: "this-run", apps: ["shed/sensors"], update: "next" },
    { id: "shed", seen: "this-run", apps: ["shed/sensors"] },
  ]);

  const problem = "This machine needs more space.";
  await show(
    withUpdates({ available: { ...available, isDownloaded: false, problem } }),
  );
  await expect(updates).toContainText(problem);
  await expect(
    systemCard.getByRole("button", { name: "Download update" }),
  ).toBeEnabled();

  await show(
    withUpdates({
      ...{ available, pausedAt: ago(3), versions: ["20261218", "20261120"] },
      runs: { name: "20261204" },
    }),
  );
  await expect(systemCard).toContainText("At the version of December 4, 2026.");
  await expect(systemCard).toContainText("Updates are paused");
  await expect(
    systemCard.getByRole("button", { name: /^Restart/ }),
  ).toBeVisible();
  await expect(
    systemCard.getByRole("button", { name: "Resume updates" }),
  ).toBeEnabled();
  await updates.getByRole("button", { name: "Other versions" }).click();
  await expect(
    updates.getByRole("button", { name: "Go to December 18, 2026" }),
  ).toBeVisible();
  await expect(
    updates.getByRole("button", { name: "Go back to November 20, 2026" }),
  ).toBeVisible();
});

test("what somebody has changed on a machine is listed, and opens when it's harmless", async ({
  page,
}) => {
  await logIn(page, "/machines/home-server/system");
  const changed = card(page, "Changed on this machine");
  await expect(changed).toContainText("Changed. Users: bob");
  // This one can hold a password, so there is nothing to open.
  await expect(changed.getByRole("button", { name: /cron/ })).toHaveCount(0);
  await changed.getByRole("button", { name: /\/etc\/hosts/ }).click();
  await expect(changed).toContainText("192.0.2.30 printer");

  await page.goto("/machines/backup-server/system");
  await expect(changed).toContainText("Nobody has changed the system by hand.");
});

test("a machine that must not be changed says why", async ({ page }) => {
  const problem =
    "Nothing can be changed while two copies of Shed are running.";
  await openShed(page, {
    machines: [{ ...shed, system: { ...system, problem } }],
  });
  await openTab(page, "System");
  await expect(page.getByText(problem)).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Restart machine" }),
  ).toBeDisabled();
  await expect(
    page.getByRole("button", { name: "Check for updates" }),
  ).toBeEnabled();
});

test("a machine without disks and updates says so", async ({ page }) => {
  await page.clock.setFixedTime("2026-05-02T12:00:00Z");
  const bare = {
    ...system,
    disks: [],
    restartNeededSince: undefined,
    updates: undefined,
  };
  const show = await openShed(page, { machines: [{ ...shed, system: bare }] });
  await openTab(page, "Storage");
  await expect(page.getByText("No disks found")).toBeVisible();
  await openTab(page, "System");
  await expect(page.getByText("Not checked yet")).toBeVisible();
  await expect(page.getByText("No restart needed")).toBeVisible();
  const updates = { checkedAt: "2026-05-01T09:00:00Z" };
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
  await expect(page.getByText("Restarting", { exact: true })).toBeVisible();
  await expect(card(page, "1 problem needs attention")).toHaveCount(0);
  await openTab(page, "System");
  await expect(card(page, "System").first()).toContainText("Restarting Shed");
  await expect(page.getByText("Offline since")).toHaveCount(0);
  await expect(page.getByText("went offline")).toHaveCount(0);
  await expect(page.getByText("Shed is offline")).toHaveCount(0);
  await expect(page.getByText(/^Last seen/)).toHaveCount(0);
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
  expect(await extra()).toBeLessThanOrEqual(0);
  await openTab(page, "System");
  expect(await extra()).toBeLessThanOrEqual(0);
  await openTab(page, "Storage");
  await page.getByRole("button", { name: /^sda/ }).click();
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

test("a machine whose key Git doesn't know offers to save it there", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/machines/home-server");
  const publicKey = `age1${"q".repeat(58)}`;
  const show = (hasOther: boolean) =>
    say("/api/events", "state", {
      machines: [
        {
          ...{ id: "home-server", name: "Home server", online: true },
          ...{ capabilities: ["apps"], missingKey: { publicKey, hasOther } },
        },
      ],
    });
  await show(false);
  await page.route("**/api/machines/save-key", (route) =>
    route.fulfill({ status: 204 }),
  );
  const sent = page.waitForRequest("**/api/machines/save-key");
  await page.getByRole("button", { name: "Save key in Git" }).click();
  expect((await sent).postDataJSON()).toEqual({ id: "home-server", publicKey });
  await show(true);
  await expect(page.getByText(publicKey)).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Save key in Git" }),
  ).toBeHidden();
});

test("a problem leads to its place on the page of the machine", async ({
  page,
}) => {
  await logIn(page, "/activity/problems");
  const failing = page.getByRole("link", {
    name: "Disk sda in Garage server is failing",
  });
  await failing.click();
  await expect(title(page, "Garage server")).toBeVisible();
  // The disk is in another tab than the one that opens first, and is open already.
  const disk = page.getByRole("button", { name: /^sda/ });
  await expect(disk).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByText("12 damaged sectors.")).toBeInViewport();
  await page.goBack();
  await expect(title(page, "Activity")).toBeVisible();
  await page.goForward();
  await expect(disk).toBeVisible();

  await openTab(page, "Overview");
  // The list says only what is wrong.
  const problems = page.getByRole("region", {
    name: "3 problems need attention",
  });
  await expect(problems).not.toContainText("sectors");
  // On the same tab, it's no step to go back from, however often somebody follows one.
  const inUse = page.getByRole("region", { name: "In use" });
  for (const _ of [1, 2]) {
    await problems.getByRole("link", { name: /almost full$/ }).click();
    await expect(inUse).toBeFocused();
    await expect(inUse).toBeInViewport();
  }
  await problems.getByRole("link", { name: /^Disk sda/ }).click();
  await expect(disk).toHaveAttribute("aria-expanded", "true");
  await page.goBack();
  await expect(problems).toBeVisible();
  await page.goBack();
  await expect(disk).toBeVisible();
});

test("a tab says that something in it needs a hand, or is new", async ({
  page,
}) => {
  const failing = {
    ...{
      id: "failing",
      machineId: "shed",
      diskId: "one",
      isAboutStorage: true,
    },
    ...{ source: "agent:shed", level: "critical" as const },
    ...{ title: "Disk sda in Shed is failing", since: ago(1) },
  };
  const show = await openShed(page, { machines: [shed], alerts: [failing] });
  const tabs = page.getByRole("navigation", { name: "Shed" });
  await expect(tabs.getByRole("link")).toHaveText([
    "Overview",
    "StorageNeeds attention",
    "SystemUpdate",
  ]);
  await show({
    machines: [{ ...shed, system: { ...system, updates: undefined } }],
  });
  await expect(tabs.getByRole("link")).toHaveText([
    "Overview",
    "Storage",
    "SystemRestart needed",
  ]);
  // Nothing is known about its disks, so an old link leads to the first tab.
  await openTab(page, "Storage");
  const { system: _, ...silent } = shed;
  await show({ machines: [silent] });
  await expect(tabs.getByRole("link")).toHaveText(["Overview", "System"]);
  await expect(card(page, "Apps")).toBeVisible();
});

test("more about a problem is on the page that it leads to", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/machines/garage-server/system");
  const alert = (id: string, more: Partial<Alert>): Alert => ({
    ...{ id, source: "github", level: "warning", title: id },
    ...{ since: new Date().toISOString(), text: `More about ${id}`, ...more },
  });
  const alerts = [
    alert("the memory", { machineId: "garage-server" }),
    alert("a test", { machineId: "garage-server", diskId: "garage-3" }),
    alert("Docker", { machineId: "garage-server", text: undefined }),
    alert("the app", {
      ...{ machineId: "home-server", appId: "home-server/grafana" },
    }),
  ];
  await say("/api/events", "state", { alerts });
  const system = page.getByRole("region", { name: "System", exact: true });
  await expect(system).toContainText("More about the memory");
  // One whose title says it all has to be there too, or the card would look fine.
  await expect(system).toContainText("Docker");
  await expect(system).not.toContainText("a test");
  await openTab(page, "Overview");
  await page
    .getByRole("region", { name: "3 problems need attention" })
    .getByRole("link", { name: "a test" })
    .click();
  await expect(page.getByText("More about a test")).toBeVisible();
  await expect(page.getByRole("button", { name: /^sdc/ })).toContainText(
    "Needs attention",
  );

  await page.goto("/apps/home-server/grafana");
  await expect(title(page, "Grafana")).toBeVisible();
  await say("/api/events", "state", { alerts });
  await expect(page.getByText("More about the app")).toBeVisible();
});

test("an address with a broken place still opens the page", async ({
  page,
}) => {
  await logIn(page);
  for (const [path, name] of [
    ["/machines/garage-server", "Garage server"],
    ["/machines/garage-server/storage", "Garage server"],
    ["/storage", "Storage"],
    ["/storage/backups", "Backups"],
    ["/settings", "Settings"],
  ] as const) {
    await page.goto(`${path}#%`);
    await expect(title(page, name)).toBeVisible();
    // The place counts only when everything is there, so a fault would show late.
    await expect(page.getByText("Loading")).toHaveCount(0);
    await page.waitForTimeout(300);
    await expect(title(page, name)).toBeVisible();
  }
});

test("an app and a VM say that they are being changed, and not that they have stopped", async ({
  page,
}) => {
  const vm: Vm = {
    ...{ id: "shed/dev", machineId: "shed", name: "dev", state: "stopped" },
    ...{ cpus: 1, memoryBytes: 2 ** 30, startsWithMachine: true, actions: [] },
  };
  const operation = (
    kind: "app" | "vm",
    { id, name }: App | Vm,
    action: Operation["action"],
  ): Operation => ({
    ...{ id: `change-${kind}`, title: `Change ${name}`, action, steps: [] },
    ...{ status: "running", startedAt: new Date().toISOString() },
    target: { kind, id, name },
  });
  const apps: App[] = [{ ...sensor, state: "stopped" }];
  const operations = [
    operation("app", sensor, "update"),
    operation("vm", vm, "restart"),
  ];
  const show = await openShed(page, {
    ...{ machines: [shed], vms: [vm], apps, operations },
  });
  const app = card(page, "Apps").getByRole("listitem");
  const machine = card(page, "VMs").getByRole("listitem");
  await expect(app).toContainText("Updating");
  await expect(app).not.toContainText("Stopped");
  await expect(machine).toContainText("Restarting");
  await expect(machine).not.toContainText("Stopped");
  await show({ machines: [shed], vms: [vm], apps, operations: [] });
  await expect(app).toContainText("Stopped");
  await expect(machine).toContainText("Stopped");
});
