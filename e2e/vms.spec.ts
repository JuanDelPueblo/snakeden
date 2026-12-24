import { expect, logIn, test, title } from "./app.ts";

test("a VM starts from the list and restarts after a question", async ({
  page,
  isMobile,
}) => {
  const name = isMobile ? "Linux test" : "Windows 11";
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

const key = `ssh-ed25519 ${"A".repeat(68)} sam@laptop`;

test("a VM is added, changed and removed", async ({ page, isMobile }) => {
  const name = isMobile ? "phone-vm" : "desk-vm";
  // Both sizes share one den, and a second try finds what the first one has left.
  test.setTimeout(90_000);
  await logIn(page, "/vms");
  await page.getByRole("link", { name: "Add VM" }).click();
  await expect(title(page, "Add a VM to Home server")).toBeFocused();
  await page.getByLabel("System", { exact: true }).selectOption("Ubuntu 26.04");
  await page.getByLabel("Name", { exact: true }).fill(name);
  await page.getByLabel("Your user name on it").fill("sam");
  await page.getByLabel("SSH key").fill("-----BEGIN OPENSSH PRIVATE KEY-----");
  await page.getByRole("button", { name: "Add VM" }).click();
  await expect(page.getByRole("alert")).toContainText("the private key");
  await page.getByLabel("SSH key").fill(key);
  await page.getByLabel("Disk in GB").fill("20");
  await page.getByRole("button", { name: "Add VM" }).click();
  // Another test may change the same machine right now, and this waits for it.
  await expect(page.getByText("Downloading Ubuntu 26.04")).toBeVisible({
    timeout: 20_000,
  });
  // The page leaves for the list by itself.
  await expect(title(page, "VMs")).toBeVisible({ timeout: 20_000 });
  await page.getByRole("link", { name }).click();
  await expect(page.getByText("192.0.2.77")).toBeVisible({ timeout: 10_000 });

  await page.getByRole("link", { name: "Change settings" }).click();
  await page.getByLabel("Memory in GB").fill("8");
  await expect(page.getByLabel("Disk in GB")).toHaveValue("20");
  await page.getByRole("button", { name: "Save settings" }).click();
  await page
    .getByRole("alertdialog", { name: `Restart ${name} to change it?` })
    .getByRole("button", { name: "Restart VM" })
    .click();
  await expect(title(page, name)).toBeVisible({ timeout: 20_000 });
  await expect(page.getByText("8 GB", { exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Remove VM" }).click();
  const question = page.getByRole("alertdialog", { name: `Remove ${name}?` });
  await expect(question).toContainText(`fast/vms/${name} stays.`);
  await question.getByRole("switch", { name: "Keep its disk" }).click();
  await expect(question).toContainText("deleted for good");
  await question.getByRole("button", { name: "Remove VM and disk" }).click();
  await expect(title(page, "VM not found")).toBeVisible({ timeout: 20_000 });
});

test("a disk with 32 GiB is shown in GB, and other settings leave it alone", async ({
  page,
}) => {
  await logIn(page, "/vms/home-server/home-assistant/settings");
  const disk = page.getByLabel("Disk in GB");
  await expect(disk).toHaveValue("34.4");
  const [sent] = await Promise.all([
    page.waitForRequest("**/api/vms/settings"),
    (async () => {
      await page.route(
        "**/api/vms/settings",
        (route) =>
          route.fulfill({ status: 400, json: { problem: "Not now." } }),
        { times: 1 },
      );
      await page
        .getByRole("switch", { name: "Start with the machine" })
        .click();
      await page.getByRole("button", { name: "Save settings" }).click();
    })(),
  ]);
  expect(sent.postDataJSON()).not.toHaveProperty("size");
  // The arrows go to whole numbers.
  await disk.press("ArrowUp");
  await expect(disk).toHaveValue("35");
  await disk.press("ArrowUp");
  await expect(disk).toHaveValue("36");
  // What the machine wouldn't take is said before anybody agrees to a restart.
  for (const wrong of ["35.4", "34"]) {
    await disk.fill(wrong);
    await page.getByRole("button", { name: "Save settings" }).click();
    await expect(disk).toBeFocused();
    await expect(page.getByRole("alertdialog")).toBeHidden();
  }
  await disk.fill("35");
  await page.getByRole("button", { name: "Save settings" }).click();
  await expect(page.getByRole("alertdialog")).toContainText("Restart");
});

test("the console of a VM takes what somebody types", async ({ page }) => {
  await logIn(page, "/vms/home-server/home-assistant");
  await page.getByRole("link", { name: "Open console" }).click();
  await expect(title(page, "Home Assistant console")).toBeVisible();
  // The lines are drawn, and a screen reader has them as a list next to that.
  const screen = page.getByRole("group", { name: "Home Assistant console" });
  await expect(screen).toContainText("home-assistant login:");
  await page.getByLabel("Type into Home Assistant").press("s");
  await page.keyboard.type("am");
  await page.keyboard.press("Enter");
  await expect(screen).toContainText("Hello, sam.");
});

test("the console says why it's closed, and opens again", async ({ page }) => {
  let isOpen = false;
  await page.routeWebSocket(/\/api\/vms\/console/, (line) => {
    if (isOpen) return void line.connectToServer();
    isOpen = true;
    line.send(
      JSON.stringify({
        problem: "Somebody has opened this console somewhere else.",
      }),
    );
    void line.close();
  });
  await logIn(page, "/vms/home-server/home-assistant/console");
  await expect(
    page.getByText("Somebody has opened this console somewhere else."),
  ).toBeVisible();
  await page.getByRole("button", { name: "Open again" }).click();
  await expect(
    page.getByRole("group", { name: "Home Assistant console" }),
  ).toContainText("home-assistant login:");
  await expect(page.getByText("The console is closed")).toBeHidden();
});

test("a VM goes back to a snapshot", async ({ page, isMobile }) => {
  // Both sizes share one den, and a VM does one thing at a time.
  test.skip(isMobile);
  const patience = { timeout: 20_000 };
  await logIn(page, "/vms/home-server/linux-test");
  const card = page.getByRole("region", { name: "Snapshots" });
  await expect(card).toContainText("No snapshots yet");
  await card.getByRole("button", { name: "Take snapshot" }).click();
  await expect(card.getByRole("listitem")).toHaveCount(1, patience);
  const goBack = card.getByRole("button", { name: /^Go back to/ });
  await expect(goBack).toBeEnabled(patience);
  await goBack.click();
  const question = page.getByRole("alertdialog", { name: /^Take Linux test/ });
  await expect(question).toContainText("so you can come back.");
  await question.getByRole("button", { name: "Go back" }).click();
  await expect(card).toContainText("Before going back", patience);
  await expect(goBack.first()).toBeEnabled(patience);

  const states = card.getByRole("listitem");
  await states
    .first()
    .getByRole("button", { name: /^Delete/ })
    .click();
  await page
    .getByRole("alertdialog", { name: /^Delete the snapshot of/ })
    .getByRole("button", { name: "Delete snapshot" })
    .click();
  await expect(states).toHaveCount(1, patience);
  await expect(card).not.toContainText("Before going back");
});

test("the network of a VM has its addresses, and says why some are missing", async ({
  page,
  context,
  isMobile,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const network = page.getByRole("region", { name: "Network" });
  await logIn(page, "/vms/home-server/home-assistant");
  await expect(network).toContainText("Connected");
  await expect(network).toContainText("Home network, br0");
  await expect(network.getByRole("listitem")).toHaveText([
    ...["192.0.2.41", "2001:db8:12::41"],
    ...["100.101.102.103", "fd7a:115c:a1e0::6601:6667"],
  ]);
  await expect(network.getByRole("heading", { level: 3 })).toHaveText([
    "Tailscale",
  ]);
  await expect(network).toContainText(/Received18 GB, now [\d.]+ kB\/s/);
  await network.getByRole("button", { name: "Copy 192.0.2.41" }).click();
  await expect(page.getByText("Address copied")).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
    "192.0.2.41",
  );

  await page.goto("/vms/home-server/old-accounting");
  await expect(network).toContainText(
    "Install the Incus agent in the VM to see all of its addresses.",
  );
  // Another test may have started this one, and the phone starts another one.
  if (isMobile) return;
  await page.goto("/vms/home-server/windows-11");
  await expect(network).toContainText("192.0.2.42");
  const stop = page.getByRole("button", { name: "Stop VM" });
  if (await stop.isVisible()) {
    await stop.click();
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Stop VM" })
      .click();
  }
  await expect(network).toContainText("Last address192.0.2.42", {
    timeout: 10_000,
  });
  await expect(network.getByText("Connected", { exact: true })).toBeHidden();
  await expect(network).not.toContainText("Received");
});
