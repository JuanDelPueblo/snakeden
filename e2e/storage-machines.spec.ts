import type { Locator } from "@playwright/test";
import type {
  Machine,
  Pool,
  Share,
  SnapshotSchedule,
} from "../src/core/types.ts";
import { expect, logIn, speakForDen, test, title } from "./app.ts";

const GB = 1e9;
const hour = 3_600_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const later = (ms: number) => new Date(Date.now() + ms).toISOString();

const system = (
  fileSystems: [path: string, used: number, total: number][],
): NonNullable<Machine["system"]> => ({
  name: "Debian GNU/Linux 13 (trixie)",
  bootId: "storage-machines",
  disks: [],
  fileSystems: fileSystems.map(([path, used, total]) => ({
    path,
    usage: { usedBytes: used * GB, totalBytes: total * GB },
  })),
});

const home: Machine = {
  id: "home-server",
  name: "Home server",
  online: true,
  capabilities: ["apps", "storage", "vms"],
  canChange: true,
  system: system([
    ["/", 40, 100],
    ["/srv/data", 30, 60],
  ]),
};
const attic: Machine = {
  id: "attic",
  name: "Attic",
  online: true,
  capabilities: ["storage"],
  canChange: true,
};
const cloud: Machine = {
  id: "cloud-server",
  name: "Cloud server",
  online: true,
  capabilities: ["apps"],
  system: system([["/", 20, 80]]),
};

const pool = (
  machineId: string,
  name: string,
  condition: Pool["condition"],
  problem?: string,
  contents: Pool["contents"] = [{ label: "Photos", bytes: 1.2 * GB }],
): Pool => ({
  id: `${machineId}/${name}`,
  machineId,
  name,
  condition,
  ...(problem && { problem }),
  ...(condition !== "healthy" && { advice: "Replace the disk." }),
  usage: { usedBytes: 1.2 * GB, totalBytes: 2 * GB },
  toleratesFailures: condition === "healthy" ? 1 : 0,
  disks: [],
  contents,
});

const share = (
  machineId: string,
  name: string,
  path: string,
  problem?: string,
): Share => ({
  id: `${machineId}/share ${name}`,
  machineId,
  name,
  path,
  clients: ["sam"],
  writers: ["sam"],
  ...(problem && { problem }),
});

const snapshot = (
  machineId: string,
  folder: string,
  problem?: string,
): SnapshotSchedule => ({
  id: `${machineId}/${folder} daily`,
  machineId,
  folder,
  schedule: "Every day at 03:00",
  keep: 14,
  lastAt: ago(8 * hour),
  nextAt: later(19 * hour),
  ...(problem && { problem }),
});

const twoMachines = {
  machines: [home, attic, cloud],
  pools: [
    pool("home-server", "tank", "healthy", undefined, [
      {
        label: "Photos",
        bytes: 1.2 * GB,
        shareId: "home-server/share Photos",
      },
    ]),
    pool("home-server", "fast", "degraded", "Disk nvme1n1 failed."),
    pool("attic", "archive", "healthy"),
    pool("attic", "backup", "failed", "Pool backup is missing."),
  ],
  shares: [
    share("home-server", "Photos", "/mnt/tank/photos"),
    share(
      "home-server",
      "Scans",
      "/mnt/tank/scans",
      "The folder /mnt/tank/scans doesn't exist.",
    ),
    share("attic", "Projects", "/mnt/archive/projects"),
    share(
      "attic",
      "Old plans",
      "/mnt/backup/plans",
      "The folder /mnt/backup/plans doesn't exist.",
    ),
  ],
  snapshots: [
    snapshot("home-server", "tank/photos"),
    snapshot("home-server", "tank/documents", "The last one failed."),
    snapshot("attic", "archive/photos"),
    snapshot("attic", "archive/old", "The last one failed."),
  ],
};

const row = (inMachine: Locator, name: string) =>
  inMachine
    .getByRole("listitem")
    .filter({ has: inMachine.page().getByRole("link", { name, exact: true }) });

test("Storage compares systems, pools and shares across machines", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/storage");
  await say("/api/events", "state", twoMachines);
  const here = page.getByRole("region", { name: home.name, exact: true });
  const other = page.getByRole("region", { name: attic.name, exact: true });
  const systemOnly = page.getByRole("region", {
    name: cloud.name,
    exact: true,
  });

  for (const machine of twoMachines.machines) {
    const heading = page.getByRole("heading", {
      level: 2,
      name: machine.name,
      exact: true,
    });
    await expect(heading.getByRole("link")).toHaveAttribute(
      "href",
      `/machines/${machine.id}/storage`,
    );
  }
  await expect(page.getByRole("link", { name: "Share a folder" })).toHaveCount(
    0,
  );
  await expect(page.getByText("Usage breakdown")).toHaveCount(0);
  await expect(row(here, "System disk")).toContainText("40 GB of 100 GB");
  await expect(row(here, "/srv/data")).toContainText("30 GB of 60 GB");
  await expect(row(systemOnly, "System disk")).toContainText("20 GB of 80 GB");
  await expect(row(here, "Pool · tank")).toContainText(
    /1.2 GB of 2 GB.*Healthy/,
  );
  await expect(row(here, "Pool · fast")).toContainText("Needs attention");
  await expect(row(other, "Pool · backup")).toContainText("Failed");
  await expect(row(other, "Pool · archive")).toContainText("Healthy");
  await expect(row(here, "Pool · backup")).toHaveCount(0);
  await expect(row(other, "Pool · fast")).toHaveCount(0);
  await expect(row(here, "SMB · Photos")).toContainText(/1.2 GB used.*On/);
  await expect(row(here, "SMB · Scans")).toContainText("Off");
  await expect(row(here, "SMB · Scans")).not.toContainText("GB used");
  await expect(row(other, "SMB · Projects")).toContainText("On");
  await expect(row(other, "SMB · Old plans")).toContainText("Off");
  await expect(other.getByText(/GB used/)).toHaveCount(0);
  for (const [region, pool] of [
    [here, "tank"],
    [other, "archive"],
  ] as const) {
    await expect(
      row(
        region.getByRole("group", { name: `Pool · ${pool}` }),
        `Snapshots on ${pool}`,
      ),
    ).toContainText(/2 schedules.*1 failed/);
  }
  const tankGroup = here.getByRole("group", { name: "Pool · tank" });
  await expect(row(tankGroup, "SMB · Photos")).toBeVisible();
  await expect(row(tankGroup, "SMB · Scans")).toBeVisible();
  await expect(
    here.getByRole("group", { name: "Pool · fast" }).getByRole("link"),
  ).toHaveCount(1);
  await expect(
    row(other.getByRole("group", { name: "Pool · backup" }), "SMB · Old plans"),
  ).toBeVisible();

  const tank = here.getByRole("link", { name: "Pool · tank" });
  await tank.click();
  await expect(page).toHaveURL(
    /\/machines\/home-server\/storage#home-server\/tank$/,
  );
  const pool = page.getByRole("region", { name: "tank", exact: true });
  await expect(pool).toBeFocused();
  await expect(pool.getByText("Usage breakdown")).toBeVisible();
  await expect(
    pool.getByRole("region", { name: "Shares on tank" }),
  ).toContainText("Scans");
  await expect(
    pool.getByRole("region", { name: "Snapshots on tank" }),
  ).toContainText("tank/documents");
  await expect(
    page.getByRole("link", { name: "Share a folder" }),
  ).toHaveAttribute("href", "/storage/shares/add?machine=home-server");
  await page.goBack();
  await expect(tank).toBeFocused();
  await here.getByRole("link", { name: "SMB · Photos" }).click();
  await expect(
    page.getByRole("listitem").filter({ hasText: "/mnt/tank/photos" }),
  ).toBeFocused();
  await page.goBack();
  await other.getByRole("link", { name: "Snapshots on archive" }).click();
  await expect(title(page, "Attic")).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Snapshots on archive" }),
  ).toBeFocused();
  await page.goBack();
  await systemOnly.getByRole("link", { name: "System disk" }).click();
  await expect(title(page, "Cloud server")).toBeVisible();
  await expect(page.locator("main :focus")).toContainText("System disk");
});

test("a direct link expands a share beyond the first eight", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/storage");
  const shares = Array.from({ length: 10 }, (_, i) =>
    share(home.id, `Folder ${i}`, `/mnt/tank/folder-${i}`),
  );
  await say("/api/events", "state", { ...twoMachines, shares });
  await page.getByRole("link", { name: "SMB · Folder 9" }).click();
  const sharesRegion = page.getByRole("region", { name: "Shares on tank" });
  await expect(
    sharesRegion
      .getByRole("listitem")
      .filter({ hasText: "/mnt/tank/folder-9" }),
  ).toBeFocused();
});

test("an offline machine shows its last report and an empty machine shows no made-up sizes", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/storage");
  const shed: Machine = {
    id: "shed",
    name: "Shed",
    online: true,
    capabilities: ["storage"],
  };
  await say("/api/events", "state", {
    ...twoMachines,
    machines: [
      home,
      { ...attic, online: false, offlineSince: ago(2 * hour) },
      shed,
      cloud,
    ],
  });
  const other = page.getByRole("region", { name: attic.name, exact: true });
  await expect(other).toContainText("Attic is offline");
  await expect(row(other, "Pool · backup")).toContainText("Failed");
  await expect(row(other, "SMB · Projects")).toBeVisible();
  const empty = page.getByRole("region", { name: shed.name, exact: true });
  await expect(empty).toContainText("No storage reported yet.");
  await expect(empty).not.toContainText("0 GB");
  await other.getByRole("link", { name: "Pool · backup" }).click();
  await expect(
    page.getByRole("region", { name: "backup", exact: true }),
  ).toBeFocused();
  await expect(page.getByRole("link", { name: "Share a folder" })).toHaveCount(
    0,
  );
});

test("a file system and a missing pool never exchange their shares or snapshots", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/storage");
  await say("/api/events", "state", {
    ...twoMachines,
    shares: [
      share(home.id, "Local", "/srv/data/local"),
      share(home.id, "Lost", "/mnt/lost/shared"),
    ],
    snapshots: [
      snapshot(home.id, "/srv/data/local"),
      snapshot(home.id, "lost/shared"),
    ],
  });
  const machine = page.getByRole("region", { name: home.name, exact: true });
  const local = machine.getByRole("group", { name: "/srv/data" });
  await expect(row(local, "SMB · Local")).toBeVisible();
  await expect(row(local, "Snapshots on /srv/data")).toContainText(
    "1 schedule",
  );
  const unmatched = machine.getByRole("group", {
    name: "Unmatched folders on Home server",
    exact: true,
  });
  await expect(row(unmatched, "SMB · Lost")).toBeVisible();
  await expect(row(unmatched, "Snapshots on unmatched folders")).toBeVisible();
  await expect(
    machine.getByRole("group", { name: "System disk" }).getByRole("link"),
  ).toHaveCount(1);
  await local.getByRole("link", { name: "Snapshots on /srv/data" }).click();
  const fileSystem = page.getByRole("region", {
    name: "/srv/data",
    exact: true,
  });
  await expect(
    fileSystem.getByRole("region", { name: "Snapshots on /srv/data" }),
  ).toBeFocused();
  await expect(
    fileSystem.getByRole("region", { name: "Shares on /srv/data" }),
  ).toContainText("Local");
  const details = page.getByRole("region", {
    name: "Unmatched folders",
    exact: true,
  });
  await expect(details).toContainText("lost/shared");
  await expect(details).not.toContainText("Local");
});

test("a mount and its drive show separate health, with unrelated drives listed separately", async ({
  page,
  isMobile,
}) => {
  if (isMobile) await page.setViewportSize({ width: 320, height: 720 });
  await logIn(page, "/storage");
  const garage = page.getByRole("region", {
    name: "Garage server",
    exact: true,
  });
  const backups = garage.getByRole("group", {
    name: "/srv/backups on Garage server",
  });
  await expect(backups).toContainText("ext4");
  await expect(backups).toContainText(/sda.*Failing/);
  await expect(backups).toContainText("Almost full");
  await expect(backups).not.toContainText("sdb");
  await expect(
    garage.getByRole("group", { name: "Unmatched disks on Garage server" }),
  ).toContainText(/sdb.*Too hot/);
  const fast = page.getByRole("group", { name: "Pool · fast on Home server" });
  await expect(fast).toContainText(/ZFS.*\/mnt\/fast/);
  await expect(fast).toContainText(/nvme1n1.*Failed/);
  await expect(fast).toContainText("NFS · projects");
  await expect(fast).toContainText("Snapshots");
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - innerWidth,
    ),
  ).toBeLessThanOrEqual(0);
  await backups.getByRole("link", { name: "/srv/backups" }).click();
  const mount = page.getByRole("region", { name: "/srv/backups", exact: true });
  await expect(mount).toBeFocused();
  await expect(mount).toContainText("ext4");
  await expect(mount).toContainText("/dev/sda1");
  await expect(mount).toContainText("99% full");
  await mount.getByRole("button", { name: /^sda.*Failing/ }).click();
  await expect(mount).toContainText("12 damaged sectors.");
  await expect(mount.getByText("/dev/sda", { exact: true })).toBeVisible();
  await expect(
    mount.getByRole("button", { name: "Start short test of sda" }),
  ).toBeVisible();
  await expect(
    page
      .getByRole("region", { name: "Unmatched disks", exact: true })
      .getByRole("button"),
  ).toHaveText(/sdb.*Too hot/);
  await expect(
    page.getByRole("region", { name: "System disk", exact: true }),
  ).toContainText(/ext4.*\/.*nvme0n1/);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth - innerWidth,
    ),
  ).toBeLessThanOrEqual(0);
});

test("two mounts on one drive have one destination for a disk alert", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/machines/home-server/storage#disk%20shared");
  const drive = {
    id: "shared",
    name: "vda",
    sizeBytes: 160e9,
    kind: "ssd" as const,
    condition: "healthy" as const,
    canTest: true,
  };
  const storage = system([
    ["/", 20, 80],
    ["/srv", 30, 80],
  ]);
  storage.disks = [drive];
  storage.fileSystems.forEach((fs) => {
    fs.diskIds = [drive.id];
    fs.fsType = "ext4";
  });
  await say("/api/events", "state", {
    machines: [{ ...home, system: storage }],
    pools: [],
    shares: [],
    snapshots: [],
    alerts: [],
  });
  await expect(page.locator('[id="disk shared"]')).toHaveCount(1);
  const button = page.getByRole("button", { name: /^vda/ });
  await expect(button).toHaveAttribute("aria-expanded", "true");
  await button.click();
  await page
    .getByRole("region", { name: "/srv", exact: true })
    .getByRole("link", { name: "vda" })
    .click();
  await expect(button).toHaveAttribute("aria-expanded", "true");
  await expect(
    page.getByRole("button", { name: "Start short test of vda" }),
  ).toHaveCount(1);
});
