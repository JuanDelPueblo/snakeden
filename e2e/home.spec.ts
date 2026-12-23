import type { Locator, Page } from "@playwright/test";
import type { App, DenState, Machine, Pool } from "../src/core/types.ts";
import { expect, logIn, speakForDen, test, title } from "./app.ts";

/** The tile of an app, which is the entry of the list and not only the link in it. */
const tileOf = (page: Page, name: string) =>
  page
    .getByRole("main")
    .getByRole("listitem")
    .filter({ has: page.getByRole("link", { name: `Details of ${name}` }) })
    .last();
const menuOf = (page: Page, name: string) =>
  page.getByRole("dialog", { name, exact: true });

/** Puts a finger on something, as a real one does it and not as a click. */
async function finger(page: Page, on: Locator) {
  await on.scrollIntoViewIfNeeded();
  const { x, y, width, height } = (await on.boundingBox())!;
  const session = await page.context().newCDPSession(page);
  const at = { x: x + width / 2, y: y + height / 2 };
  const touch = (type: string, touchPoints: { x: number; y: number }[]) =>
    session.send("Input.dispatchTouchEvent", {
      type: type as "touchStart",
      touchPoints,
    });
  await touch("touchStart", [at]);
  return {
    move: (dx: number, dy: number) =>
      touch("touchMove", [{ x: at.x + dx, y: at.y + dy }]),
    up: () => touch("touchEnd", []),
  };
}
/** Longer than a long press takes. */
const hold = 700;

test("a tile opens its app in a new tab, and the keyboard reaches its details", async ({
  page,
  context,
  isMobile,
}) => {
  await logIn(page);
  const tile = page.getByRole("link", {
    name: "Jellyfin (opens in a new tab)",
  });
  const opened = context.waitForEvent("page");
  if (isMobile) await tile.tap();
  else await tile.click();
  await opened;
  await expect(page).toHaveURL("/");

  const details = page.getByRole("link", { name: "Details of Jellyfin" });
  const before = await tileOf(page, "Jellyfin").boundingBox();
  await expect(details).toHaveCSS("opacity", "0");
  await tile.focus();
  await page.keyboard.press("Tab");
  await expect(details).toBeFocused();
  await expect(details).toHaveCSS("opacity", "1");
  expect(await tileOf(page, "Jellyfin").boundingBox()).toEqual(before);
  await page.keyboard.press("Enter");
  await expect(title(page, "Jellyfin")).toBeVisible();
});

test("the details of a tile appear below a mouse, and its own menu stays", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile);
  await logIn(page);
  const details = page.getByRole("link", { name: "Details of Sonarr" });
  await expect(details).toHaveCSS("opacity", "0");
  await tileOf(page, "Sonarr").hover();
  await expect(details).toHaveCSS("opacity", "1");

  await page.evaluate(() =>
    addEventListener("contextmenu", (event) => {
      document.title = event.defaultPrevented ? "taken" : "left alone";
    }),
  );
  const link = page.getByRole("link", { name: /^Sonarr/ });
  await link.click({ button: "right" });
  await expect(page).toHaveTitle("left alone");
  await link.hover();
  await page.mouse.down();
  await page.waitForTimeout(hold);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  // Moving away first keeps the app closed.
  await page.mouse.move(2, 2);
  await page.mouse.up();

  await tileOf(page, "Sonarr").hover();
  await details.click();
  await expect(title(page, "Media")).toBeVisible();
});

test("a long press opens a menu, and neither the app nor the browser's own menu", async ({
  page,
  context,
  isMobile,
}) => {
  test.skip(!isMobile);
  await page.addInitScript(() => {
    navigator.vibrate = (length) => {
      document.documentElement.dataset.ticks += `${String(length)} `;
      return true;
    };
  });
  await logIn(page);
  const tile = tileOf(page, "Grafana");
  // There is nothing for a finger to hit by mistake.
  await expect(tile.getByRole("link", { name: /^Details/ })).toHaveCSS(
    "pointer-events",
    "none",
  );
  const { up } = await finger(page, tile);
  const menu = menuOf(page, "Grafana");
  await expect(menu).toBeVisible();
  expect(
    await tile.evaluate((element) =>
      element.dispatchEvent(
        new PointerEvent("contextmenu", {
          ...{ bubbles: true, cancelable: true, pointerType: "touch" },
        }),
      ),
    ),
  ).toBe(false);
  await up();
  await page.waitForTimeout(300);
  await expect(menu).toBeVisible();
  expect(context.pages()).toHaveLength(1);
  await expect(page.locator("html")).toHaveAttribute(
    "data-ticks",
    /^undefined10 $/,
  );
  await expect(menu.getByText("Running")).toBeVisible();
  await expect(menu.getByText("Home server")).toBeVisible();
  await expect(menu.getByRole("link", { name: /^Open app/ })).toHaveAttribute(
    "href",
    "https://grafana.example.com",
  );
  await menu.getByRole("button", { name: "Restart app" }).tap();
  const question = page.getByRole("alertdialog", { name: "Restart Grafana?" });
  await expect(question).toBeVisible();
  await expect(menu).toHaveCount(0);
  await question.getByRole("button", { name: "Cancel" }).tap();
  await expect(question).toHaveCount(0);

  // A tap still opens the app afterwards.
  const opened = context.waitForEvent("page");
  await tile.tap();
  await opened;

  await (await finger(page, tile)).up();
  await page.waitForTimeout(hold);
  await expect(menu).toHaveCount(0);
});

test("the menu of a tile leads to the details, and Back closes it", async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile);
  await logIn(page, "/apps");
  await page.getByRole("link", { name: "Home", exact: true }).tap();
  await expect(title(page, "Home")).toBeAttached();
  // A part of an app has the state of its own, and the actions are for all of the app.
  const prowlarr = page
    .getByRole("main")
    .getByRole("listitem")
    .filter({ has: page.getByRole("link", { name: "Details of Prowlarr" }) })
    .last();
  const first = await finger(page, prowlarr);
  const menu = menuOf(page, "Prowlarr");
  await expect(menu.getByText("Stopped")).toBeVisible();
  await first.up();
  await expect(menu.getByText("Media on Home server")).toBeVisible();
  await expect(menu.getByRole("link", { name: /^Open/ })).toHaveCount(0);
  await expect(
    menu.getByRole("button", { name: "Restart Media" }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(page).toHaveURL("/");

  const second = await finger(page, prowlarr);
  await expect(menu).toBeVisible();
  await second.up();
  await menu.getByRole("link", { name: "App details" }).tap();
  await expect(title(page, "Media")).toBeVisible();
});

test("a finger that scrolls opens nothing", async ({
  page,
  context,
  isMobile,
}) => {
  test.skip(!isMobile);
  await logIn(page);
  const { move, up } = await finger(page, tileOf(page, "Grafana"));
  for (const far of [-6, -14, -30, -60]) await move(0, far);
  await page.waitForTimeout(hold);
  await up();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(context.pages()).toHaveLength(1);
});

test("tiles stand below each other in all groups", async ({ page }) => {
  await logIn(page);
  await expect(
    page.getByRole("link", { name: "Details of Grafana" }),
  ).toBeAttached();
  const phone = [320, 390, 412];
  for (const width of [...phone, 820, 1024, 1280, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    const { icons, columns } = await page.evaluate(() => {
      const tiles = [...document.querySelectorAll("li:has([data-opens])")];
      const boxes = tiles.map((tile) =>
        tile
          .querySelector("[data-opens]")!
          .closest("li")!
          .firstElementChild!.firstElementChild!.getBoundingClientRect(),
      );
      const grid = document.querySelector(
        "section:has([data-opens])",
      )!.parentElement!;
      return {
        icons: boxes.map(({ x, width, height }) =>
          [x, width, height].map((one) => Math.round(one * 2) / 2),
        ),
        columns: getComputedStyle(grid).gridTemplateColumns.split(" ").length,
      };
    });
    const places = new Set(icons.map(([x]) => x));
    expect.soft(places.size, `${width} px`).toBeLessThanOrEqual(columns);
    // Each picture has the same room, whatever its shape is.
    const sizes = new Set(icons.map(([, wide, high]) => `${wide} ${high}`));
    expect.soft([...sizes], `${width} px`).toEqual(["48 48"]);
    expect
      .soft(
        await page.evaluate(
          () => document.documentElement.scrollWidth <= innerWidth,
        ),
        `${width} px`,
      )
      .toBe(true);
  }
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

test("the settings say when the tokens for Git end", async ({ page }) => {
  await logIn(page, "/settings");
  await expect(page.getByText(/^GITHUB_TOKEN ends on .*20\d\d/)).toBeVisible();
  await expect(
    page.getByText(/^GITHUB_MACHINES_TOKEN ends on .*20\d\d/),
  ).toBeVisible();
});

test("without any apps, Home offers to install one", async ({ page }) => {
  const say = await speakForDen(page);
  await logIn(page);
  await say("/api/events", "state", { apps: [], bookmarks: [] });
  await expect(page.getByText("No apps yet")).toBeVisible();
  await page.getByRole("link", { name: "Install app" }).click();
  await expect(title(page, "Install app")).toBeVisible();
});
