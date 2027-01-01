import type { Alert, App, Machine, MachineLoad } from "../src/core/types.ts";
import { expect, logIn, speakForDen, test, title } from "./app.ts";

const ago = (days: number) =>
  new Date(Date.now() - days * 86_400_000).toISOString();

const shed: Machine = {
  id: "shed",
  name: "Shed",
  online: true,
  capabilities: ["apps"],
  system: {
    name: "Debian GNU/Linux 13 (trixie)",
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

test("Machines ignores an old card preference and opens each machine from the list", async ({
  page,
}) => {
  await page.addInitScript(() =>
    localStorage.setItem("machines-view", "cards"),
  );
  await logIn(page, "/machines");
  const row = page.getByRole("region", { name: "Home server" });
  await expect(row).toBeVisible();
  await expect(page.getByRole("group", { name: "View" })).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: /^(Cards|List)$/ }),
  ).toHaveCount(0);
  await expect(row.getByRole("link")).toHaveCount(1);
  await expect(row.getByRole("img", { name: /^Pool · tank:/ })).toBeVisible();
  await row.getByRole("link", { name: "Home server" }).click();
  await expect(title(page, "Home server")).toBeVisible();
  await page.getByRole("main").getByRole("link", { name: "Machines" }).click();
  await expect(title(page, "Machines")).toBeVisible();
  await expect(row.getByRole("img", { name: /^Memory:/ })).toBeVisible();
});

test("the machine list shows status, problems and resources with one link per machine", async ({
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
  await expect(
    region.getByRole("listitem").filter({ hasText: /^Apps\s+30\s+GB$/ }),
  ).toBeAttached();
  await expect(
    region.getByRole("img", { name: "System disk: 40%, 40 GB of 100 GB" }),
  ).toBeVisible();
});

test("the list fits a small phone with a long machine name", async ({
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

  await expect(region.getByText("6 GB of 16 GB")).toBeVisible();
  await expect(region.getByText("97 GB of 100 GB")).toBeVisible();
});

for (const path of ["/", "/machines"]) {
  test(`three, four and five readings use the same columns on ${path}`, async ({
    page,
    isMobile,
  }) => {
    await logIn(page, path);
    const rings = (name: string) =>
      page.getByRole("region", { name, exact: true }).getByRole("img");
    await expect(rings("Garage server")).toHaveCount(5);
    await expect(rings("Home server")).toHaveCount(4);
    await expect(rings("Backup server")).toHaveCount(3);
    await page.evaluate(() => document.fonts.ready);
    for (const width of isMobile ? [390, 320] : [1440, 1200, 1024]) {
      await page.setViewportSize({ width, height: 900 });
      const positions = (name: string) =>
        rings(name).evaluateAll((elements) =>
          elements.map((element) => {
            const { x, y, width } = element.getBoundingClientRect();
            return { center: Math.round(x + width / 2), top: Math.round(y) };
          }),
        );
      const garage = await positions("Garage server");
      const centers = garage.map((ring) => ring.center);
      for (const other of ["Home server", "Backup server"]) {
        const row = await positions(other);
        expect(row.map((ring) => ring.center)).toEqual(
          centers.slice(0, row.length),
        );
      }
      if (path === "/machines") {
        const offline = await positions("Workshop server");
        expect(offline[0]?.center).toBe(centers[0]);
        if (width >= 1200)
          expect(new Set(garage.map((ring) => ring.top)).size).toBe(1);
      }
      const wrapped = garage.find((ring) => ring.top !== garage[0]!.top);
      if (wrapped) expect(wrapped.center).toBe(centers[0]);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width);
    }
  });
}
