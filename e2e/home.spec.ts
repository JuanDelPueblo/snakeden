import type { Locator } from "@playwright/test";
import type { App, DenState, Machine, Pool } from "../src/core/types.ts";
import { expect, logIn, speakForDen, test, title } from "./app.ts";

test("a tile opens its app in a new tab, and its details have their own control", async ({
  page,
  context,
  isMobile,
}) => {
  await logIn(page);
  const tile = page.getByRole("link", {
    name: "Jellyfin (opens in a new tab)",
  });
  const details = page.getByRole("link", { name: "Details of Jellyfin" });

  const opened = context.waitForEvent("page");
  if (isMobile) await tile.tap();
  else await tile.click();
  await opened;
  await expect(page).toHaveURL("/");

  if (isMobile) {
    const box = await details.boundingBox();
    expect(Math.min(box!.width, box!.height)).toBeGreaterThanOrEqual(44);
    await details.tap();
  } else {
    await tile.focus();
    await page.keyboard.press("Tab");
    await expect(details).toBeFocused();
    await page.keyboard.press("Enter");
  }
  await expect(title(page, "Jellyfin")).toBeVisible();
});

test("a part of an app with its own name has a tile and leads to the app", async ({
  page,
}) => {
  await logIn(page);
  await expect(page.getByRole("link", { name: /^Sonarr/ })).toHaveAttribute(
    "href",
    "https://sonarr.example.com",
  );
  await page.getByRole("link", { name: "Details of Sonarr" }).click();
  await expect(title(page, "Media")).toBeVisible();
});

test("one key opens the search, and it finds parts of apps", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile);
  await logIn(page);
  await expect(title(page, "Home")).toBeVisible();
  await page.keyboard.press("/");
  const search = page.getByPlaceholder("Search apps");
  await expect(search).toBeFocused();
  await page.keyboard.type("sonarr/");
  await expect(search).toHaveValue("sonarr/");
  await page.keyboard.press("Backspace");
  await expect(page.getByRole("option", { name: "Sonarr" })).toBeVisible();
});

test("an offline machine is one problem and says since when", async ({
  page,
}) => {
  await logIn(page);
  await expect(page.getByText(/^\d+ problems need attention$/)).toBeVisible();
  const problems = page.getByRole("list", { name: "Problems" });
  await expect(problems.getByRole("link").first()).toHaveText(
    "Workshop server is offline",
  );
  await expect(problems.getByText("OctoPrint")).toHaveCount(0);

  await problems.getByRole("link", { name: "Workshop server" }).click();
  await expect(title(page, "Workshop server")).toBeVisible();
  // It was 26 hours ago when the den started.
  await expect(
    page.getByText(/^Offline since .+\((yesterday|2 days ago)\)$/),
  ).toBeVisible();
  await expect(page.getByText("Before the machine went offline")).toBeVisible();
});

test("a failed disk leads to its place in storage, with what it means", async ({
  page,
}) => {
  await logIn(page);
  await page
    .getByRole("link", { name: "Disk nvme1n1 in pool fast has failed" })
    .click();
  await expect(title(page, "Storage")).toBeVisible();
  const pool = page.getByRole("region", { name: "fast" });
  await expect(pool.getByRole("heading", { name: "fast" })).toBeInViewport();
  await expect(
    pool.getByText("Loses data if another disk fails"),
  ).toBeVisible();
  await pool.getByRole("link", { name: "Immich" }).click();
  await expect(title(page, "Immich")).toBeVisible();
});

test("a group of apps has its name also for a screen reader", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page);
  const bookmark = { name: "Router", url: "https://router.example.com" };
  await say("/api/events", "state", {
    bookmarks: [{ ...bookmark, group: "At my parents" }],
  });
  await expect(
    page.getByRole("region", { name: "At my parents" }),
  ).toContainText("Router");
});

test("nothing moves while values change", async ({ page }) => {
  const say = await speakForDen(page);
  await logIn(page);
  const machine = page
    .getByRole("listitem")
    .filter({ has: page.getByRole("link", { name: "Home server" }) })
    .filter({ hasText: "Processor" });
  await expect(machine).toBeVisible();
  // Text is measured with its real font only.
  await page.evaluate(() => document.fonts.ready.then(() => {}));
  const places = (rows: Locator) =>
    rows.evaluateAll((all) =>
      all.map((one) => {
        const { x, y, width, height } = one.getBoundingClientRect();
        return [x, y, width, height].map(Math.round);
      }),
    );
  // The rest of the state stays as it is, because a new problem may well move things.
  const machines = await page.evaluate(
    () =>
      new Promise<Machine[]>((resolve) => {
        const stream = new EventSource("/api/events");
        stream.addEventListener("state", ({ data }) => {
          stream.close();
          resolve((JSON.parse(data) as DenState).machines);
        });
      }),
  );
  await say("/api/events", "state", { machines });
  const everything = page.getByRole("main").getByRole("link");
  const before = await places(everything);
  for (const share of [0.02, 1]) {
    const changed = machines.map((one) =>
      one.memory
        ? {
            ...one,
            cpuUse: share,
            memory: { ...one.memory, usedBytes: share * one.memory.totalBytes },
          }
        : one,
    );
    await say("/api/events", "state", { machines: changed });
    await expect(machine).toContainText(share === 1 ? "100%" : "2%");
    expect(await places(everything)).toEqual(before);
  }
});

test("old values aren't passed off as new ones", async ({ page }) => {
  await logIn(page);
  await expect(page.getByText(/problems need attention$/)).toBeVisible();
  // Leaving the page stores what it knows.
  await page.goto("/settings");
  await page.evaluate(() => {
    const kept = JSON.parse(localStorage.getItem("den")!);
    kept.at -= 3 * 60 * 60_000;
    sessionStorage.setItem("old", JSON.stringify(kept));
  });
  await page.addInitScript(() => {
    localStorage.setItem("den", sessionStorage.getItem("old")!);
  });
  await page.route("**/api/{events,session}", (route) => route.abort());
  await page.goto("/");
  await expect(
    page.getByText(/^\d+ problems needed attention 3 hr ago$/),
  ).toBeVisible();
});

test("a pool that never opened doesn't claim to be empty or unchecked", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page);
  const pool: Pool = {
    id: "home-server/fast",
    machineId: "home-server",
    name: "fast",
    condition: "failed",
    problem: "Pool fast can't be opened",
    advice: "Check that all its disks are connected.",
    usage: { usedBytes: 0, totalBytes: 0 },
    toleratesFailures: 0,
    disks: [],
    contents: [],
  };
  await say("/api/events", "state", { pools: [pool] });
  await expect(page.getByText("fast", { exact: true })).toHaveCount(0);
  await expect(page.getByText("0 B")).toHaveCount(0);

  await page.getByRole("link", { name: "Storage", exact: true }).click();
  await expect(title(page, "Storage")).toBeVisible();
  await expect(page.getByText(pool.problem!)).toBeVisible();
  await expect(page.getByText("0 B")).toHaveCount(0);
  await expect(page.getByText("Nothing yet")).toHaveCount(0);
  await expect(page.getByText(/checked for damage/i)).toHaveCount(0);

  const card = page.getByRole("region", { name: "fast" });
  await card.getByRole("link", { name: "Home server" }).click();
  await expect(title(page, "Home server")).toBeVisible();
  await expect(
    page.getByRole("link", { name: "fast", exact: true }),
  ).toBeVisible();
  await expect(page.getByText("0 B")).toHaveCount(0);
});

test("an app that isn't running opens its details, not its dead address", async ({
  page,
  isMobile,
}) => {
  const say = await speakForDen(page);
  await logIn(page);
  // Its machine is offline.
  await expect(
    page.getByRole("link", { name: "Details of OctoPrint" }),
  ).toHaveCount(1);
  await expect(page.getByRole("link", { name: /^OctoPrint/ })).toHaveCount(0);
  const app = (name: string, state: App["state"]): App => ({
    id: `home-server/${name.toLowerCase()}`,
    machineId: "home-server",
    name,
    state,
    services: [],
    links: [{ label: "Open", url: "https://app.example.com" }],
    updateAvailable: false,
    actions: [],
  });
  await say("/api/events", "state", {
    apps: [app("Recipes", "stopped"), app("Letters", "unhealthy")],
  });
  await expect(
    page.getByRole("link", { name: "Letters (opens in a new tab)" }),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: /^Recipes/ })).toHaveCount(0);
  await page.getByRole("link", { name: "Details of Recipes" }).click();
  await expect(title(page, "Recipes")).toBeVisible();

  if (isMobile) return;
  await page.goto("/");
  await expect(title(page, "Home")).toBeVisible();
  await page.keyboard.press("Control+k");
  await expect(page.getByPlaceholder("Search apps")).toBeFocused();
  await page.keyboard.type("octoprint");
  const option = page.getByRole("option", { name: /^Details of OctoPrint/ });
  await expect(option).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await expect(title(page, "OctoPrint")).toBeVisible();
});

test("Home greets the person by the name from the settings", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile, "Both sizes share one den.");
  await logIn(page, "/settings");
  const name = page.getByRole("textbox", { name: "Your name" });
  await expect(name).toHaveValue("Alex");
  await name.fill(" Robin ");
  await page.getByRole("button", { name: "Save name" }).click();
  await expect(page.getByText("Name saved")).toBeVisible();
  await expect(name).toHaveValue("Robin");
  await page.getByRole("link", { name: "Home", exact: true }).click();
  await expect(page.getByText("Welcome, Robin")).toBeVisible();

  await page.goto("/settings");
  await name.fill("");
  await page.getByRole("button", { name: "Save name" }).click();
  await expect(page.getByText("Name removed")).toBeVisible();
  await page.goto("/");
  await expect(page.getByText("Welcome", { exact: true })).toBeVisible();
});

test("a machine leads from the list of all to its own page", async ({
  page,
}) => {
  await logIn(page, "/machines");
  const card = page.getByRole("region", { name: "Home server" });
  // Its pools, and not the disk that they are on.
  await expect(card).toContainText(/\d+ GB of 32 GB/);
  await expect(card).toContainText("12 TB of 22 TB");
  await expect(card).not.toContainText("Disk");
  await expect(
    page.getByRole("region", { name: "Workshop server" }),
  ).toContainText("Offline since");
  await card.getByRole("link").click();
  await expect(title(page, "Home server")).toBeVisible();
  await page.getByRole("main").getByRole("link", { name: "Machines" }).click();
  await expect(title(page, "Machines")).toBeVisible();
});

test("the page of GitHub says when its tokens end", async ({ page }) => {
  await logIn(page, "/settings/connections/github");
  const tokens = page.getByRole("region", { name: "Tokens" });
  for (const name of ["GITHUB_TOKEN", "GITHUB_MACHINES_TOKEN"]) {
    await expect(tokens).toContainText(name);
  }
  await expect(tokens.getByText(/^Ends on .*20\d\d/)).toHaveCount(2);
});

test("without any apps, Home offers to install one", async ({ page }) => {
  const say = await speakForDen(page);
  await logIn(page);
  await say("/api/events", "state", { apps: [], bookmarks: [] });
  await expect(page.getByText("No apps yet")).toBeVisible();
  await page.getByRole("link", { name: "Install app" }).click();
  await expect(title(page, "Install app")).toBeVisible();
});
