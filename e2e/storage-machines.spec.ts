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

const home: Machine = {
  id: "home-server",
  name: "Home server",
  online: true,
  capabilities: ["apps", "storage", "vms"],
  canChange: true,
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
};

const pool = (
  machineId: string,
  name: string,
  condition: Pool["condition"],
  problem?: string,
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
  contents: [{ label: "Photos", bytes: 1.2 * GB }],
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
    pool("home-server", "tank", "healthy"),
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

test("storage keeps each machine's pools, shares and snapshots together", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/storage");
  await say("/api/events", "state", twoMachines);

  await expect(title(page, "Storage")).toBeVisible();
  // A machine that can't do storage isn't in the list.
  await expect(page.getByRole("heading", { name: "Cloud server" })).toHaveCount(
    0,
  );

  const homeRegion = page.getByRole("region", {
    name: "Home server",
    exact: true,
  });
  const atticRegion = page.getByRole("region", { name: "Attic", exact: true });
  await expect(
    homeRegion.getByRole("heading", { level: 2, name: "Home server" }),
  ).toBeVisible();
  await expect(
    atticRegion.getByRole("heading", { level: 2, name: "Attic" }),
  ).toBeVisible();

  // The problems come first inside each machine, not across machines.
  const homePools = homeRegion.getByRole("region", { name: "Pools" });
  await expect(homePools.getByRole("heading", { level: 4 })).toHaveText([
    "fast",
    "tank",
  ]);
  const atticPools = atticRegion.getByRole("region", { name: "Pools" });
  await expect(atticPools.getByRole("heading", { level: 4 })).toHaveText([
    "backup",
    "archive",
  ]);
  await expect(homeRegion.getByText("backup", { exact: true })).toHaveCount(0);
  await expect(atticPools.getByText("fast", { exact: true })).toHaveCount(0);

  const homeShares = homeRegion.getByRole("region", { name: "Shares" });
  const atticShares = atticRegion.getByRole("region", { name: "Shares" });
  await expect(
    homeShares.getByRole("heading", { level: 3, name: "Shares" }),
  ).toBeVisible();
  await expect(atticShares.getByRole("listitem").first()).toContainText(
    "Old plans",
  );
  await expect(homeShares.getByRole("listitem").first()).toContainText("Scans");
  await expect(homeShares).not.toContainText("Old plans");

  const homeSnapshots = homeRegion.getByRole("region", { name: "Snapshots" });
  const atticSnapshots = atticRegion.getByRole("region", { name: "Snapshots" });
  await expect(
    homeSnapshots.getByRole("heading", { level: 3, name: "Snapshots" }),
  ).toBeVisible();
  await expect(homeSnapshots.getByRole("listitem").first()).toContainText(
    "tank/documents",
  );
  await expect(atticSnapshots.getByRole("listitem").first()).toContainText(
    "archive/old",
  );
  await expect(atticSnapshots).not.toContainText("tank/documents");

  // Each machine still offers its own share action.
  await expect(
    homeShares.getByRole("link", { name: "Share a folder" }),
  ).toHaveAttribute("href", "/storage/shares/add?machine=home-server");
  await expect(
    atticShares.getByRole("link", { name: "Share a folder" }),
  ).toHaveAttribute("href", "/storage/shares/add?machine=attic");
  // Deep links still reach each pool. The heading links to the machine once.
  await expect(page.locator('[id="attic/backup"]')).toBeVisible();
  await expect(
    atticRegion
      .getByRole("heading", { name: "Attic", level: 2 })
      .getByRole("link", { name: "Attic" }),
  ).toHaveAttribute("href", "/machines/attic");
});

test("an offline machine keeps its grouped storage and status, and an empty machine stays visible", async ({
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
      {
        ...attic,
        online: false,
        offlineSince: ago(2 * hour),
      },
      shed,
      cloud,
    ],
  });

  await expect(
    page.getByRole("heading", { level: 2, name: "Attic" }),
  ).toBeVisible();
  const atticRegion = page.getByRole("region", { name: "Attic", exact: true });
  await expect(atticRegion).toContainText("Attic is offline");
  await expect(atticRegion.getByText("Pool backup is missing.")).toBeVisible();
  // An offline machine can't change its shares right now.
  await expect(
    atticRegion.getByRole("link", { name: "Share a folder" }),
  ).toHaveCount(0);
  await expect(
    atticRegion.getByRole("listitem").filter({ hasText: "Projects" }),
  ).toBeVisible();

  const homeRegion = page.getByRole("region", {
    name: "Home server",
    exact: true,
  });
  await expect(homeRegion).not.toContainText("Attic is offline");
  await expect(
    homeRegion.getByRole("link", { name: "Share a folder" }),
  ).toBeVisible();

  // A machine with storage but nothing on it yet is still there.
  const shedRegion = page.getByRole("region", { name: "Shed", exact: true });
  await expect(shedRegion).toContainText("No pools, shares or snapshots yet.");
  await expect(
    shedRegion.getByRole("link", { name: "Share a folder" }),
  ).toHaveCount(0);
});
