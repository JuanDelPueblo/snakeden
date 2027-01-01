import { expect, logIn, speakForDen, test } from "./app.ts";
import type { App, DenState, Machine, Vm } from "../src/core/types.ts";

const GB = 1e9;
const machine: Machine = {
  ...{ id: "shed", name: "Shed", online: true, capabilities: ["apps"] },
  system: {
    ...{ name: "Debian GNU/Linux 13 (trixie)", bootId: "one", disks: [] },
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
      highest: { processor: 0.95, memory: 0.4 },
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
    ...["Apps 30 GB", "System 10 GB", "Files 97 GB"],
  ]);
  await expect(card.getByText("97% full")).toBeVisible();
  // The last hour, as far as it is known, with the time when nobody measured.
  await expect(card.getByText("5 min ago", { exact: true })).toHaveCount(2);
  await expect(card.getByText("Highest 95%")).toBeVisible();
  await expect(
    card.getByText("In the last 5 minutes: between 10% and 95%"),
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

test("a card doesn't move while a machine is calm, busy or new", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/machines");
  const load = (cores: number, memoryBytes: number) => [
    {
      ...{ machineId: "shed", threads: 4, cores: cores * 2, vms: [] },
      memory: { usedBytes: memoryBytes * 2, totalBytes: 16 * 2 ** 30 },
      apps: [{ id: "shed/wiki", cores, memoryBytes }],
    },
  ];
  await say("/api/events", "state", {
    ...{ ...state, loads: load(0.5, 2 ** 30), pastLoads: [] },
  });
  await page.getByRole("link", { name: "Shed" }).click();
  const card = page.getByRole("region", { name: "In use" });
  const height = async () => (await card.boundingBox())!.height;
  await expect(card.getByText("Less than 1 min ago")).toHaveCount(2);
  const before = await height();
  const shares = Array.from({ length: 59 }, () => 1);
  const pastLoads = [
    {
      ...{ machineId: "shed", processor: shares, memory: shares },
      highest: { processor: 1, memory: 1 },
    },
  ];
  for (const more of [
    { pastLoads },
    { loads: load(0, 1007 * 2 ** 20) },
    { loads: load(2, 7.9 * 2 ** 30) },
  ]) {
    await say("/api/events", "state", more);
    await expect(card.getByText("59 min ago")).toHaveCount(2);
    expect(await height()).toBe(before);
  }
  // Only the one that changed comes, and the rest stays.
  const [busy] = load(1, 2 ** 30);
  await say("/api/events", "state", { changed: { loads: [busy] } });
  await expect(card.getByText("50%").first()).toBeVisible();
  expect(await height()).toBe(before);
});

test("machines that are offline keep the legend of what is on their disks", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/machines");
  await say("/api/events", "state", {
    ...{ ...state, machines: [{ ...machine, online: false }] },
  });
  const legend = page.getByRole("main").locator("ul[aria-hidden]").first();
  await expect(
    page.getByRole("img", { name: /^System disk: 40%, 40 GB of 100 GB/ }),
  ).toBeVisible();
  await expect(legend.locator("li")).toHaveText(["Apps", "Files", "System"]);
  await page.goto("/");
  await say("/api/events", "state", {
    ...{ ...state, machines: [{ ...machine, online: false }] },
  });
  const card = page.getByRole("region", { name: "Machines" });
  await expect(card.getByText("Offline")).toBeVisible();
  await expect(card.locator("ul[aria-hidden]")).toHaveCount(0);
});

test("the name of a part and its amount stay in one line", async ({ page }) => {
  for (const [tab, name] of [
    ["", "In use"],
    ["/storage", "Pools"],
  ] as const) {
    await logIn(page, `/machines/home-server${tab}`);
    const parts = page
      .getByRole("region", { name, exact: true })
      .getByRole("listitem")
      .filter({ hasText: /^(Apps|VMs|Files|Snapshots|System) [\d.]+ ?\S+$/ });
    await expect(parts.first()).toBeVisible();
    for (const part of await parts.all()) {
      const { lines, isCut } = await part.evaluate((element) => ({
        lines: Math.round(
          element.getBoundingClientRect().height /
            Number.parseFloat(getComputedStyle(element).lineHeight),
        ),
        // The next one begins where the column ends.
        isCut: element.scrollWidth > element.clientWidth,
      }));
      expect({ lines, isCut }).toEqual({ lines: 1, isCut: false });
    }
  }
});

test("nothing moves when the first numbers of a machine arrive", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/");
  const app: App = {
    ...{ id: "shed/wiki", machineId: "shed", name: "Wiki", state: "running" },
    ...{ services: [], links: [], updateAvailable: false, actions: [] },
  };
  const vm: Vm = {
    ...{ id: "shed/dev", machineId: "shed", name: "dev", state: "running" },
    ...{ cpus: 1, memoryBytes: 2 ** 30, startsWithMachine: true, actions: [] },
  };
  const early = {
    ...{ ...state, loads: [], pastLoads: [], apps: [app], vms: [vm] },
    machines: [{ ...machine, tellsLoad: true as const }],
  };
  const { loads, pastLoads } = state;
  for (const name of ["Machines", "In use"]) {
    await say("/api/events", "state", early);
    if (name === "In use") {
      await page.getByRole("link", { name: "Shed" }).first().click();
    }
    const card = page.getByRole("region", { name, exact: true });
    await expect(card.getByText("Processor")).toBeVisible();
    await expect(card.getByText("not known yet").first()).toBeAttached();
    const before = await card.boundingBox();
    await say("/api/events", "state", { loads, pastLoads });
    await expect(card.getByText("50%").first()).toBeVisible();
    await expect(card.getByText("not known yet")).toHaveCount(0);
    expect(await card.boundingBox()).toEqual(before);
  }
  // An old agent never says it, so nobody waits for that.
  await say("/api/events", "state", { ...early, machines: [machine] });
  const card = page.getByRole("region", { name: "In use" });
  await expect(card.getByText("System disk")).toBeVisible();
  await expect(card.getByText("Processor")).toHaveCount(0);
});
