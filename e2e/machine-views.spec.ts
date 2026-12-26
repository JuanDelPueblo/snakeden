import type { Alert, App, Machine, MachineLoad } from "../src/core/types.ts";
import { expect, logIn, speakForDen, test, title } from "./app.ts";

const ago = (days: number) =>
  new Date(Date.now() - days * 86_400_000).toISOString();

const viewButton = (
  page: Parameters<typeof logIn>[0],
  name: "List" | "Cards",
) => page.getByRole("button", { name, exact: true });

const shed: Machine = {
  id: "shed",
  name: "Shed",
  online: true,
  capabilities: ["apps"],
  system: {
    name: "AlmaLinux 10.3",
    bootId: "this-run",
    disks: [],
    fileSystems: [
      {
        path: "/",
        usage: { usedBytes: 40e9, totalBytes: 100e9 },
        appBytes: 30e9,
      },
    ],
  },
};

const sensors: App = {
  id: "shed/sensors",
  machineId: "shed",
  name: "Sensors",
  state: "running",
  services: [],
  links: [],
  updateAvailable: false,
  actions: [],
};

const alert: Alert = {
  id: "shed/disk-one",
  machineId: "shed",
  diskId: "one",
  source: "agent:shed",
  level: "critical",
  title: "Disk sda in Shed is failing",
  since: ago(1),
};

test("the view switch defaults to List, remembers a choice and keeps it across pages", async ({
  page,
}) => {
  await logIn(page, "/machines");
  const list = viewButton(page, "List");
  const cards = viewButton(page, "Cards");
  const region = page.getByRole("region", { name: "Home server" });

  await expect(page.getByRole("group", { name: "View" })).toBeVisible();
  await expect(list).toHaveAttribute("aria-pressed", "true");
  await expect(cards).toHaveAttribute("aria-pressed", "false");
  await expect(region).toBeVisible();
  // List rows use dividers and keep one link per machine.
  await expect(region.getByRole("listitem")).toHaveCount(0);
  await expect(region.getByRole("link")).toHaveCount(1);
  await expect(region).toContainText("Online");
  await expect(region).not.toContainText("Disk");

  await cards.focus();
  await page.keyboard.press("Space");
  await expect(cards).toHaveAttribute("aria-pressed", "true");
  await expect(list).toHaveAttribute("aria-pressed", "false");
  await expect(cards).toBeFocused();
  await expect(region.getByRole("link")).toHaveCount(1);

  await page.reload();
  await expect(title(page, "Machines")).toBeVisible();
  await expect(viewButton(page, "Cards")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(viewButton(page, "List")).toHaveAttribute(
    "aria-pressed",
    "false",
  );

  await region.getByRole("link", { name: "Home server" }).click();
  await expect(title(page, "Home server")).toBeVisible();
  await page.getByRole("main").getByRole("link", { name: "Machines" }).click();
  await expect(title(page, "Machines")).toBeVisible();
  await expect(viewButton(page, "Cards")).toHaveAttribute(
    "aria-pressed",
    "true",
  );

  await viewButton(page, "List").click();
  await expect(viewButton(page, "List")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await page.reload();
  await expect(title(page, "Machines")).toBeVisible();
  await expect(viewButton(page, "List")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
});

test("both views keep status, problems, resources, add machine and one link per machine", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/machines");
  await say("/api/events", "state", {
    machines: [shed],
    apps: [sensors],
    vms: [],
    loads: [],
    pastLoads: [],
    pools: [],
    alerts: [alert],
    operations: [],
  });

  for (const view of ["List", "Cards"] as const) {
    await viewButton(page, view).click();
    const region = page.getByRole("region", { name: "Shed" });
    await expect(region).toBeVisible();
    await expect(
      region.getByRole("heading", { level: 2, name: "Shed" }),
    ).toBeVisible();
    await expect(region).toContainText("Online");
    await expect(region).toContainText("1 problem needs attention");
    await expect(region).toContainText("40 GB of 100 GB");
    await expect(region).toContainText("1 app");
    await expect(region.getByRole("link")).toHaveCount(1);
    await expect(region.getByRole("link")).toHaveAttribute(
      "href",
      "/machines/shed",
    );
    await expect(page.getByRole("link", { name: "Add machine" })).toBeVisible();
    if (view === "Cards") {
      await expect(
        region.getByRole("listitem").filter({ hasText: /^Apps\s+30\s+GB$/ }),
      ).toBeAttached();
    } else {
      await expect(region.getByRole("listitem")).toHaveCount(0);
    }
  }
});

test("the view switch and list work when browser storage is blocked", async ({
  page,
}) => {
  await page.addInitScript(() => {
    Object.defineProperty(globalThis, "localStorage", {
      get() {
        throw new DOMException("Blocked", "SecurityError");
      },
    });
  });
  await logIn(page, "/machines");
  const list = viewButton(page, "List");
  const cards = viewButton(page, "Cards");
  await expect(list).toHaveAttribute("aria-pressed", "true");

  await cards.click();
  await expect(cards).toHaveAttribute("aria-pressed", "true");
  await expect(list).toHaveAttribute("aria-pressed", "false");

  await page.reload();
  await expect(title(page, "Machines")).toBeVisible();
  await expect(viewButton(page, "List")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await viewButton(page, "Cards").click();
  await expect(viewButton(page, "Cards")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
});

test("both views fit a small phone with a long machine name", async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile);
  await page.setViewportSize({ width: 320, height: 640 });
  const say = await speakForDen(page);
  await logIn(page, "/machines");
  const longName = `Shed ${"behind-the-house".repeat(3)}`;
  const load: MachineLoad = {
    machineId: "shed",
    threads: 4,
    cores: 2,
    memory: { usedBytes: 6 * 2 ** 30, totalBytes: 16 * 2 ** 30 },
    apps: [{ id: "shed/sensors", cores: 1, memoryBytes: 3 * 2 ** 30 }],
    vms: [],
  };
  await say("/api/events", "state", {
    machines: [
      {
        ...shed,
        name: longName,
        tellsLoad: true,
        system: {
          ...shed.system!,
          fileSystems: [
            {
              path: "/srv/a-very-long-filesystem-name",
              usage: { usedBytes: 97e9, totalBytes: 100e9 },
              level: "critical",
            },
          ],
        },
      },
    ],
    apps: [sensors],
    vms: [],
    loads: [load],
    pastLoads: [],
    pools: [],
    alerts: [],
    operations: [],
  });

  const region = page.getByRole("region", { name: longName });
  await expect(region).toBeVisible();
  const extra = () =>
    page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  expect(await extra()).toBeLessThanOrEqual(0);

  await viewButton(page, "Cards").click();
  await expect(viewButton(page, "Cards")).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  expect(await extra()).toBeLessThanOrEqual(0);
  await viewButton(page, "List").click();
  expect(await extra()).toBeLessThanOrEqual(0);
});
