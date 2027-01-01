import type { Machine, MachineLoad, Pool } from "../src/core/types.ts";
import { expect, logIn, speakForDen, test, title } from "./app.ts";

const GB = 1e9;
const GiB = 2 ** 30;

const baseMachine: Machine = {
  id: "ring-shed",
  name: "Ring shed",
  online: true,
  capabilities: ["apps", "storage"],
  tellsLoad: true,
};

const machine = (changes: Partial<Machine> = {}): Machine => ({
  ...baseMachine,
  ...changes,
});

const system = (
  fileSystems: NonNullable<Machine["system"]>["fileSystems"],
): NonNullable<Machine["system"]> => ({
  name: "Debian GNU/Linux 13 (trixie)",
  bootId: "ring-test",
  disks: [],
  fileSystems,
});

const pool = (name: string, changes: Partial<Pool> = {}): Pool => ({
  id: `ring-shed/${name}`,
  machineId: "ring-shed",
  name,
  condition: "healthy",
  usage: { usedBytes: 500 * GB, totalBytes: 1000 * GB },
  toleratesFailures: 1,
  disks: [],
  contents: [],
  ...changes,
});

const load: MachineLoad = {
  machineId: "ring-shed",
  threads: 4,
  cores: 2,
  memory: { usedBytes: 6 * GiB, totalBytes: 16 * GiB },
  apps: [],
  vms: [],
};

for (const path of ["/", "/machines"]) {
  test(`Home and Machines show identical percentages and capacities on ${path}`, async ({
    page,
  }) => {
    const say = await speakForDen(page);
    await logIn(page, path);
    await say("/api/events", "state", {
      machines: [machine()],
      pools: [
        pool("tank", {
          usage: { usedBytes: 550 * GB, totalBytes: 1000 * GB },
          contents: [
            { label: "Jellyfin", bytes: 200 * GB, appId: "ring-shed/jellyfin" },
            { label: "Files", bytes: 350 * GB },
          ],
        }),
        pool("fast", {
          usage: { usedBytes: 500 * GB, totalBytes: 2000 * GB },
          contents: [{ label: "VMs", bytes: 500 * GB, kind: "vms" }],
        }),
      ],
      loads: [load],
      apps: [],
      vms: [],
    });
    const card = page.getByRole("region", {
      name: path === "/" ? "Machines" : "Ring shed",
    });
    for (const [label, percent] of [
      ["Processor", "50%"],
      ["Memory", "38%"],
      ["Pool · tank", "55%"],
      ["Pool · fast", "25%"],
    ] as const) {
      const ring = card.getByRole("img", { name: new RegExp(`^${label}:`) });
      await expect(ring).toBeVisible();
      await expect(ring).toHaveAttribute("aria-label", new RegExp(percent));
      await expect(ring.getByText(percent)).toBeVisible();
      await expect(ring.locator("svg circle").last()).toHaveAttribute(
        "stroke-linecap",
        "butt",
      );
      await expect(card.getByText(label, { exact: true })).toBeVisible();
    }
    await expect(card.getByRole("img")).toHaveCount(4);
    await expect(
      card.getByRole("img", { name: "Memory: 38%, 6 GB of 16 GB" }),
    ).toBeVisible();
    await expect(
      card.getByRole("listitem").filter({ hasText: /^Apps 200 GB$/ }),
    ).toBeAttached();
    await expect(
      card.getByRole("listitem").filter({ hasText: /^Files 350 GB$/ }),
    ).toBeAttached();
    for (const capacity of [
      "6 GB of 16 GB",
      "550 GB of 1 TB",
      "500 GB of 2 TB",
    ]) {
      await expect(card.getByText(capacity, { exact: true })).toBeVisible();
      await expect(
        card.getByRole("img", { name: new RegExp(capacity) }),
      ).toHaveCount(1);
    }
    const legend = (path === "/" ? card : page.getByRole("main"))
      .locator("ul[aria-hidden]")
      .first();
    await expect(legend.locator("li")).toHaveText([
      "Apps",
      "VMs",
      "Files",
      "System",
    ]);

    await card.getByRole("link", { name: "Ring shed" }).click();
    await expect(title(page, "Ring shed")).toBeVisible();
  });
}

test("rings keep 100% and long labels inside a 320 px phone", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 640 });
  const say = await speakForDen(page);
  await logIn(page);
  const name =
    "A very long machine name that must wrap instead of pushing the card wider";
  const poolName =
    "a-very-long-pool-name-that-must-wrap-without-clipping-anywhere";
  await say("/api/events", "state", {
    machines: [machine({ name })],
    pools: [
      pool(poolName, {
        usage: { usedBytes: 1000 * GB, totalBytes: 1000 * GB },
      }),
    ],
    loads: [
      {
        ...load,
        cores: 4,
        memory: { usedBytes: 16 * GiB, totalBytes: 16 * GiB },
      },
    ],
    apps: [],
    vms: [],
  });
  const card = page.getByRole("region", { name: "Machines" });
  await expect(card.getByRole("link", { name })).toBeVisible();
  await expect(
    card.getByRole("img", { name: /^Processor: 100%/ }),
  ).toBeVisible();
  await expect(card.getByRole("img", { name: /^Memory: 100%/ })).toBeVisible();
  await expect(
    card.getByRole("img", {
      name: new RegExp(`^Pool · ${poolName}: 100% full`),
    }),
  ).toBeVisible();
  await expect(card.getByText("100%", { exact: true })).toHaveCount(3);
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    ),
  ).toBeLessThanOrEqual(0);

  const checks = await card.evaluate((element) => {
    const cardBox = element.getBoundingClientRect();
    const titleBox = element.querySelector("h3")!.getBoundingClientRect();
    return {
      titleInsideCard:
        titleBox.left >= cardBox.left - 0.5 &&
        titleBox.right <= cardBox.right + 0.5,
      rings: [...element.querySelectorAll('[role="img"]')].map((ring) => {
        const ringBox = ring.getBoundingClientRect();
        const percent = ring.querySelector("span[aria-hidden]")!;
        const range = document.createRange();
        range.selectNodeContents(percent);
        const numberBox = range.getBoundingClientRect();
        const label = ring.nextElementSibling as HTMLElement;
        const labelBox = label.getBoundingClientRect();
        return {
          label: ring.getAttribute("aria-label"),
          numberInside:
            numberBox.width > 0 &&
            numberBox.left >= ringBox.left - 0.5 &&
            numberBox.right <= ringBox.right + 0.5 &&
            numberBox.top >= ringBox.top - 0.5 &&
            numberBox.bottom <= ringBox.bottom + 0.5,
          labelInsideCard:
            labelBox.left >= cardBox.left - 0.5 &&
            labelBox.right <= cardBox.right + 0.5,
          labelNotCut: label.scrollWidth <= label.clientWidth + 1,
        };
      }),
    };
  });
  expect(checks.titleInsideCard).toBe(true);
  expect(checks.rings).toHaveLength(3);
  for (const ring of checks.rings) {
    expect(ring).toMatchObject({
      numberInside: true,
      labelInsideCard: true,
      labelNotCut: true,
    });
  }
});

test("a pending or offline machine doesn't pretend to be busy", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page);
  await say("/api/events", "state", {
    machines: [machine()],
    pools: [],
    loads: [],
    apps: [],
    vms: [],
  });
  const card = page.getByRole("region", { name: "Machines" });
  const processor = card.getByRole("img", {
    name: "Processor: not known yet",
  });
  await expect(processor).toBeVisible();
  await expect(card.getByRole("img")).toHaveCount(2);
  await expect(card.getByText("Processor", { exact: true })).toBeVisible();
  await expect(card.getByText("not known yet").first()).toBeAttached();
  await expect(card.getByText(/ of [0-9]+ [KMGT]?B/)).toHaveCount(0);
  await expect(processor.locator("svg circle")).toHaveCount(1);
  await expect(card.getByText("%", { exact: false })).toHaveCount(0);

  await say("/api/events", "state", {
    machines: [machine({ online: false })],
    loads: [load],
    pools: [pool("tank")],
  });
  await expect(card.getByText("Offline")).toBeVisible();
  await expect(card.getByRole("img")).toHaveCount(0);
  await expect(card.getByText("Processor")).toHaveCount(0);
  await expect(card.getByText("Pool · tank", { exact: true })).toHaveCount(0);
  await expect(card.locator("ul[aria-hidden]")).toHaveCount(0);
});

test("storage rings keep warning and read-only meaning", async ({ page }) => {
  const say = await speakForDen(page);
  await logIn(page);
  const { tellsLoad: _, ...silent } = baseMachine;
  await say("/api/events", "state", {
    machines: [
      {
        ...silent,
        system: system([
          {
            path: "/",
            usage: { usedBytes: 40 * GB, totalBytes: 100 * GB },
            appBytes: 30 * GB,
          },
          {
            path: "/srv/backups",
            usage: { usedBytes: 97 * GB, totalBytes: 100 * GB },
            level: "warning",
          },
          {
            path: "/mnt/read-only",
            usage: { usedBytes: 100 * GB, totalBytes: 100 * GB },
            readOnly: true,
          },
        ]),
      },
    ],
    pools: [],
    loads: [],
    apps: [],
    vms: [],
  });
  const card = page.getByRole("region", { name: "Machines" });
  const warning = card.getByRole("img", {
    name: /^\/srv\/backups: 97% full/,
  });
  await expect(warning).toBeVisible();
  await expect(warning).toHaveAttribute("aria-label", /97 GB of 100 GB/);
  await expect(warning.getByText("97%")).toBeVisible();
  await expect(card.getByText("full", { exact: true })).toHaveCount(1);
  await expect(card.getByText("/srv/backups", { exact: true })).toBeVisible();

  const readOnly = card.getByRole("img", {
    name: "/mnt/read-only (read-only): 100%",
  });
  await expect(readOnly).toBeVisible();
  await expect(readOnly.getByText("100%")).toBeVisible();
  await expect(
    card.getByText("/mnt/read-only (read-only)", { exact: true }),
  ).toBeVisible();

  await expect(
    card.getByRole("img", { name: /^System disk: 40%/ }),
  ).toBeVisible();
  await expect(
    card.getByRole("listitem").filter({ hasText: /^Apps 30 GB$/ }),
  ).toBeAttached();
  await expect(
    card.getByRole("listitem").filter({ hasText: /^System 10 GB$/ }),
  ).toBeAttached();

  const legend = card.locator("ul[aria-hidden]").first();
  await expect(legend.locator("li")).toHaveText(["Apps", "Files", "System"]);
});
