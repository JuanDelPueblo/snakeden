import { expect, logIn, speakForDen, test } from "./app.ts";
import type { DenState, Machine } from "../src/core/types.ts";

const GB = 1e9;
const machine: Machine = {
  ...{ id: "shed", name: "Shed", online: true, capabilities: ["apps"] },
  system: {
    ...{ name: "AlmaLinux 10.3", bootId: "one", disks: [] },
    fileSystems: [
      {
        path: "/",
        usage: { usedBytes: 40 * GB, totalBytes: 100 * GB },
        appBytes: 30 * GB,
      },
      {
        path: "/srv/films",
        usage: { usedBytes: 97 * GB, totalBytes: 100 * GB },
        level: "critical",
      },
    ],
  },
};
const state: Partial<DenState> = {
  machines: [machine],
  pools: [],
  loads: [
    {
      ...{ machineId: "shed", threads: 4, cores: 2 },
      memory: { usedBytes: 6 * 2 ** 30, totalBytes: 16 * 2 ** 30 },
      apps: [{ id: "shed/wiki", cores: 1, memoryBytes: 3 * 2 ** 30 }],
      vms: [{ id: "shed/dev", cores: 0.8, memoryBytes: 2 * 2 ** 30 }],
    },
  ],
  pastLoads: [
    {
      machineId: "shed",
      processor: [0.1, 0.9, null, null, 0.2],
      memory: [0.3, 0.3, null, null, 0.3],
    },
  ],
};

test("a machine says what takes its processor, memory and disks", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/machines");
  await say("/api/events", "state", state);
  await page.getByRole("link", { name: "Shed" }).click();
  const card = page.getByRole("region", { name: "In use" });
  // Each amount stands next to its name, also for people who see no colours.
  await expect(card.getByRole("listitem")).toHaveText([
    ...["Apps 25%", "VMs 20%", "System 5%"],
    ...["Apps 3 GB", "VMs 2 GB", "System 1 GB"],
    ...["Apps 30 GB", "System 10 GB"],
  ]);
  await expect(card.getByText("97% full")).toBeVisible();
  // The last hour, as far as it is known, with the time when nobody measured.
  await expect(card.getByText("5 minutes ago", { exact: true })).toHaveCount(2);
  await expect(card.getByText("Highest 90%")).toBeVisible();
  await expect(
    card.getByText("In the last 5 minutes: between 10% and 90%"),
  ).toBeAttached();
  await expect(card.locator("svg").first().locator("polyline")).toHaveCount(2);

  await say("/api/events", "state", {
    machines: [{ ...machine, online: false }],
  });
  await expect(card.getByText("Before the machine went offline")).toBeVisible();
  await expect(card.getByText("Processor")).toHaveCount(0);
  await expect(card.getByText("/srv/films")).toBeVisible();
});

test("the overview says what the colours mean, and only those that are there", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/");
  await say("/api/events", "state", state);
  const card = page.getByRole("region", { name: "Machines" });
  const legend = card.locator("ul[aria-hidden]").first();
  await expect(legend.locator("li")).toHaveText([
    ...["Apps", "VMs", "Files", "System"],
  ]);
  // Screen readers get the amounts with each bar.
  await expect(card.getByText("3 GB")).toBeAttached();
  // Without anybody who measures, the disks are still there.
  await say("/api/events", "state", { loads: [], pastLoads: [] });
  await expect(card.getByText("/srv/films")).toBeVisible();
});
