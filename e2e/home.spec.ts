import type { Locator, Page } from "@playwright/test";
import type {
  App,
  DenState,
  MachineLoad,
  Operation,
  Pool,
} from "../src/core/types.ts";
import {
  expect,
  finger,
  logIn,
  speakForDen,
  test,
  tileOf,
  title,
  touchAt,
} from "./app.ts";

const menuOf = (page: Page, name: string) =>
  page.getByRole("dialog", { name, exact: true });

/** Longer than a long press takes. */
const hold = 700;

test("a tile opens its app in a new tab, and the keyboard reaches its menu", async ({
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

  const button = page.getByRole("button", { name: "Actions for Jellyfin" });
  await page.mouse.move(2, 2);
  const before = await tileOf(page, "Jellyfin").boundingBox();
  await expect(button).toHaveCSS("opacity", "0");
  await tile.focus();
  await page.keyboard.press("Tab");
  await expect(button).toBeFocused();
  await expect(button).toHaveCSS("opacity", "1");
  expect(await tileOf(page, "Jellyfin").boundingBox()).toEqual(before);
  await page.keyboard.press("Enter");
  const menu = page.getByRole("menu", { name: "Actions for Jellyfin" });
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(button).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(
    menu.getByRole("menuitem", { name: "App details" }),
  ).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(title(page, "Jellyfin")).toBeVisible();
});

test("a mouse gets the menu of a tile from a button, and the browser's own menu stays", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile);
  await logIn(page);
  const button = page.getByRole("button", { name: "Actions for Sonarr" });
  await expect(button).toHaveCSS("opacity", "0");
  await tileOf(page, "Sonarr").hover();
  await expect(button).toHaveCSS("opacity", "1");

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
  await button.click();
  const menu = page.getByRole("menu", { name: "Actions for Sonarr" });
  await expect(menu).toContainText("Media on Home server");
  // The mouse is somewhere else then, and the button still says whose menu it is.
  await page.mouse.move(2, 2);
  await expect(button).toHaveCSS("opacity", "1");
  for (const name of [
    "App details",
    "Open Sonarr (opens in a new tab)",
    "Restart Media",
    "Stop Media",
  ]) {
    await expect(menu.getByRole("menuitem", { name })).toBeVisible();
  }
  await menu.getByRole("menuitem", { name: "Stop Media" }).click();
  const question = page.getByRole("alertdialog", { name: "Stop Media?" });
  await question.getByRole("button", { name: "Cancel" }).click();
  await expect(question).toHaveCount(0);

  // Nothing can be done with a bookmark.
  await expect(tileOf(page, "Router")).toBeVisible();
  await expect(
    tileOf(page, "Router").getByRole("button", { includeHidden: true }),
  ).toHaveCount(0);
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
  // The browser would give the focus to whatever is where the finger was, and an entry would get a ring.
  await expect(menu).toBeFocused();
  await expect(menu).toHaveCSS("outline-style", "none");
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
  // A slow tap in the menu is still a tap.
  const slow = await finger(
    page,
    menu.getByRole("button", { name: "Restart app" }),
  );
  await page.waitForTimeout(hold);
  await slow.up();
  const question = page.getByRole("alertdialog", { name: "Restart Grafana?" });
  await expect(question).toBeVisible();
  await expect(menu).toHaveCount(0);
  await question.getByRole("button", { name: "Cancel" }).tap();
  await expect(question).toHaveCount(0);
  await expect(tile.getByRole("link")).toBeFocused();

  // A tap still opens the app afterwards.
  const opened = context.waitForEvent("page");
  await tile.tap();
  await opened;

  await (await finger(page, tile)).up();
  await page.waitForTimeout(hold);
  await expect(menu).toHaveCount(0);
});

test("the menu for one part of an app says which app it changes", async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile);
  const say = await speakForDen(page);
  await logIn(page);
  const link = { label: "Prowlarr", url: "https://prowlarr.example.com" };
  const media: App = {
    ...{ id: "home-server/media", machineId: "home-server", name: "Media" },
    state: "partial",
    services: [{ name: "prowlarr", image: "prowlarr:1", state: "stopped" }],
    links: [{ ...link, tile: { service: "prowlarr" } }],
    ...{ updateAvailable: false, actions: ["restart", "update"] },
  };
  await say("/api/events", "state", { apps: [media] });
  const first = await finger(page, tileOf(page, "Prowlarr"));
  const menu = menuOf(page, "Prowlarr");
  await expect(menu.getByText("Stopped")).toBeVisible();
  await first.up();
  await expect(menu.getByText("Media on Home server")).toBeVisible();
  // Nothing answers at its address, and Git has no update.
  await expect(menu.getByRole("listitem")).toHaveText([
    "App details",
    "Restart Media",
  ]);
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);

  const second = await finger(page, tileOf(page, "Prowlarr"));
  await expect(menu).toBeVisible();
  await second.up();
  await menu.getByRole("link", { name: "App details" }).tap();
  await expect(title(page, "Media")).toBeVisible();
});

test("a tile says that its app is being changed, and not that it has stopped", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page);
  const app: App = {
    ...{ id: "home-server/wiki", machineId: "home-server", name: "Wiki" },
    ...{ state: "stopped", services: [], updateAvailable: false, actions: [] },
    links: [{ label: "Open", url: "https://wiki.example.com" }],
  };
  const operation: Operation = {
    ...{ id: "1", title: "Update Wiki", action: "update", steps: [] },
    ...{ status: "running", startedAt: new Date().toISOString() },
    target: { kind: "app", id: app.id, name: app.name },
  };
  await say("/api/events", "state", { apps: [app], operations: [operation] });
  const tile = tileOf(page, "Wiki");
  await expect(tile).toContainText("Updating");
  await expect(tile).not.toContainText("Stopped");
  const over = { ...operation, status: "succeeded" as const };
  await say("/api/events", "state", { apps: [app], operations: [over] });
  await expect(tile).toContainText("Stopped");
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

test("two fingers open nothing, wherever the second one is", async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile);
  await logIn(page);
  const { join, up } = await finger(page, tileOf(page, "Grafana"));
  await join(0, 160);
  await page.waitForTimeout(hold);
  await up();
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("a second tap on an entry of the menu hits nothing below it", async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile);
  await logIn(page);
  const { up } = await finger(page, tileOf(page, "Grafana"));
  const menu = menuOf(page, "Grafana");
  const entry = menu.getByRole("button", { name: "Stop app" });
  await expect(entry).toBeVisible();
  await up();
  await page.waitForTimeout(300);
  const { x, y, height } = (await entry.boundingBox())!;
  const at = { x: x + 40, y: y + height / 2 };
  // The bottom bar is there.
  await page.touchscreen.tap(at.x, at.y);
  await page.waitForTimeout(400);
  const before = page.url();
  await page.touchscreen.tap(at.x, at.y);
  await page.waitForTimeout(300);
  expect(page.url()).toBe(before);
  // A tap somewhere else counts right away.
  const question = page.getByRole("alertdialog", { name: "Stop Grafana?" });
  await question.getByRole("button", { name: "Cancel" }).tap();
  await expect(question).toHaveCount(0);
});

test("on a device with a mouse and a touch screen, a tap opens the app and not the menu", async ({
  page,
  isMobile,
}) => {
  test.skip(isMobile);
  await logIn(page);
  // Playwright's own touch screen would take the mouse away.
  expect(
    await page.evaluate(() => matchMedia("(any-hover: hover)").matches),
  ).toBe(true);
  const tile = tileOf(page, "Grafana");
  const button = tile.getByRole("button", { name: "Actions for Grafana" });
  await expect(tile).toBeVisible();
  await tile.evaluate((one) => one.scrollIntoView({ block: "center" }));
  const { x, y, width } = (await tile.boundingBox())!;
  // Another tab would take the next touch.
  await page.evaluate(() =>
    addEventListener("click", (event) => {
      event.preventDefault();
      const link = (event.target as Element).closest("a, button");
      document.title = link?.textContent ?? "";
    }),
  );
  // Where the button would be.
  for (const [left, top] of [
    [24, 22],
    [10, 8],
    [40, 40],
  ] as const) {
    await page.evaluate(() => (document.title = ""));
    const { up } = await touchAt(page, { x: x + width - left, y: y + top });
    await page.waitForTimeout(80);
    await up();
    await expect(page).toHaveTitle("Grafana (opens in a new tab)");
    await expect(page.getByRole("menu")).toHaveCount(0);
    await expect(button).toHaveCSS("opacity", "0");
  }
  await tile.hover();
  await expect(button).toHaveCSS("opacity", "1");
  await button.click();
  await expect(page.getByRole("menu")).toBeVisible();
});

test("a screen reader on a phone can press the button that nobody sees", async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile);
  await logIn(page);
  const button = page.getByRole("button", { name: "Actions for Grafana" });
  await button.evaluate((one) => one.scrollIntoView({ block: "center" }));
  // VoiceOver presses what is in the middle of the button, unless that is something around the button.
  const isFree = await button.evaluate((one) => {
    const { x, y, width, height } = one.getBoundingClientRect();
    const hit = document.elementFromPoint(x + width / 2, y + height / 2);
    return hit?.contains(one);
  });
  expect(isFree).toBe(true);
  await button.evaluate((one) => (one as HTMLElement).click());
  await expect(
    page.getByRole("menu", { name: "Actions for Grafana" }),
  ).toBeVisible();
});

test("tiles stand below each other in all groups", async ({ page }) => {
  await logIn(page);
  await expect(
    page.getByRole("button", { name: "Actions for Grafana" }),
  ).toBeAttached();
  const phone = [320, 390, 412];
  for (const width of [...phone, 820, 1024, 1280, 1920]) {
    await page.setViewportSize({ width, height: 900 });
    const { fullIcons, allIcons, columns, compactMisaligned } =
      await page.evaluate(() => {
        const grids = [
          ...document.querySelectorAll("section:has([data-opens]) ul"),
        ];
        const fullGrids = grids.filter(
          (ul) => ul.querySelectorAll("li:has([data-opens])").length > 2,
        );
        const gridIcons = (ul: Element) =>
          [...ul.querySelectorAll("li:has([data-opens])")].map((tile) =>
            tile
              .querySelector("[data-opens]")!
              .closest("li")!
              .firstElementChild!.firstElementChild!.getBoundingClientRect(),
          );
        const fullBoxes = fullGrids.flatMap(gridIcons);
        const allBoxes = grids.flatMap(gridIcons);
        const toTuple = ({ x, width, height }: DOMRect) =>
          [x, width, height].map((one) => Math.round(one * 2) / 2);
        const firstFull = fullGrids[0] ?? grids[0]!;
        return {
          fullIcons: fullBoxes.map(toTuple),
          allIcons: allBoxes.map(toTuple),
          columns:
            getComputedStyle(firstFull).gridTemplateColumns.split(" ").length,
          compactMisaligned: grids
            .filter((ul) => !fullGrids.includes(ul))
            .some((ul) => {
              const cols =
                getComputedStyle(ul).gridTemplateColumns.split(" ").length;
              const xs = new Set(gridIcons(ul).map((b) => toTuple(b)[0]));
              return xs.size > cols;
            }),
        };
      });
    const places = new Set(fullIcons.map(([x]) => x));
    expect.soft(places.size, `${width} px`).toBeLessThanOrEqual(columns);
    expect.soft(compactMisaligned, `${width} px`).toBe(false);
    // Each picture has the same room, whatever its shape is.
    const sizes = new Set(allIcons.map(([, wide, high]) => `${wide} ${high}`));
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

test("Home leads with the most urgent problem and links to all problems in Activity", async ({
  page,
}) => {
  await logIn(page);
  await expect(page.getByText(/^\d+ problems need attention$/)).toBeVisible();
  // The current battery alert comes before yesterday's outage.
  await expect(
    page.getByRole("link", {
      name: "Home server has 25 minutes left on battery",
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Workshop server is offline" }),
  ).toHaveCount(0);

  await page
    .getByRole("link", { name: /problems need attention in Activity/ })
    .click();
  await expect(title(page, "Activity")).toBeVisible();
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

test("the most urgent problem leads to its remedy", async ({ page }) => {
  await logIn(page);
  await page
    .getByRole("link", {
      name: "Home server has 25 minutes left on battery",
    })
    .click();
  await expect(page).toHaveURL(/\/machines\/home-server\/system#ups$/);
  await expect(title(page, "Home server")).toBeVisible();
  await expect(page.getByRole("region", { name: "UPS" })).toBeVisible();
});

test("a failed disk leads to its place in storage, with what it means", async ({
  page,
}) => {
  await logIn(page);
  await page
    .getByRole("link", { name: /problems need attention in Activity/ })
    .click();
  await expect(title(page, "Activity")).toBeVisible();
  await page
    .getByRole("link", {
      name: "Home server · Disk nvme1n1 in pool fast has failed",
    })
    .click();
  await expect(title(page, "Home server")).toBeVisible();
  const pool = page.getByRole("region", { name: "fast", exact: true });
  await expect(
    pool.getByRole("heading", { name: "fast", exact: true }),
  ).toBeInViewport();
  await expect(pool).toBeFocused();
  await expect(
    pool.getByText("Home server · Disk nvme1n1 in pool fast has failed"),
  ).toBeInViewport();
  await page.keyboard.press("Tab");
  await expect(pool.locator(":focus")).toHaveCount(1);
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
  const loads = await page.evaluate(
    () =>
      new Promise<MachineLoad[]>((resolve) => {
        const stream = new EventSource("/api/events");
        stream.addEventListener("state", ({ data }) => {
          stream.close();
          resolve((JSON.parse(data) as DenState).loads);
        });
      }),
  );
  await say("/api/events", "state", { loads });
  const everything = page.getByRole("main").getByRole("link");
  const before = await places(everything);
  for (const share of [0.02, 1]) {
    const changed = loads.map((one) => ({
      ...one,
      cores: share * one.threads!,
      memory: { ...one.memory!, usedBytes: share * one.memory!.totalBytes },
    }));
    await say("/api/events", "state", { loads: changed });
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
  await expect(page.getByText("Pool · fast", { exact: true })).toHaveCount(0);
  await expect(page.getByText("0 B")).toHaveCount(0);

  await page.getByRole("link", { name: "Storage", exact: true }).click();
  await expect(title(page, "Storage")).toBeVisible();
  const link = page.getByRole("link", { name: "Pool · fast" });
  await expect(link).toBeVisible();
  await expect(page.getByText("0 B")).toHaveCount(0);
  await link.click();
  const detail = page.getByRole("region", { name: "fast", exact: true });
  await expect(detail).toBeFocused();
  await expect(detail).toContainText(pool.problem!);
  await expect(detail).not.toContainText("0 B");
  await expect(detail).not.toContainText("Nothing yet");
  await expect(detail).not.toContainText(/checked for damage/i);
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
  const name = page.getByRole("textbox", { name: "Name on Home" });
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
  await expect(page.getByRole("link", { name: "Edit Home" })).toBeVisible();
  await page.getByRole("link", { name: "Install app" }).click();
  await expect(title(page, "Install app")).toBeVisible();
});

test("the first app group fits on a small phone", async ({ page }) => {
  const say = await speakForDen(page);
  await page.setViewportSize({ width: 320, height: 568 });
  await logIn(page);
  const first = page.getByRole("link", {
    name: "Forgejo (opens in a new tab)",
  });
  await expect(first).toBeVisible();
  // The config tests may have applied every pending change on the shared server.
  const configSources: DenState["configSources"] = [
    {
      id: "homelab",
      name: "homelab",
      changes: Array.from({ length: 12 }, (_, i) => ({
        id: `change-${i}`,
        kind: "add",
        title: `App ${i} on Home server`,
      })),
    },
  ];
  await say("/api/events", "state", { configSources });
  await expect(
    page.getByRole("link", { name: "12 config changes", exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    ),
  ).toBe(0);
  const fits = await page.evaluate(() => {
    const bar = [...document.querySelectorAll('nav[aria-label="Main"]')].find(
      (one) => one.getBoundingClientRect().height > 0,
    )!;
    const tile = document
      .querySelector("li:has([data-opens])")!
      .getBoundingClientRect();
    return tile.bottom <= bar.getBoundingClientRect().top + 1;
  });
  expect(fits).toBe(true);
});

test("groups and tiles keep their visual order in the keyboard order", async ({
  page,
}) => {
  await logIn(page);
  const { tiles, groups, dense } = await page.evaluate(() => {
    const links = [...document.querySelectorAll("main li [data-opens]")];
    return {
      tiles: links.map((link) => {
        const { top, left } = link.closest("li")!.getBoundingClientRect();
        return {
          name: link.getAttribute("title"),
          top: Math.round(top),
          left: Math.round(left),
        };
      }),
      groups: [
        ...document.querySelectorAll("main section:has([data-opens]) h2"),
      ].map((one) => ({
        name: one.textContent,
        top: Math.round(one.getBoundingClientRect().top),
      })),
      dense: [
        ...document.querySelectorAll("main section:has([data-opens]) ul"),
      ].some((one) => getComputedStyle(one).gridAutoFlow.includes("dense")),
    };
  });
  const visualTiles = tiles.toSorted(
    (a, b) => a.top - b.top || a.left - b.left,
  );
  expect(visualTiles.map(({ name }) => name)).toEqual(
    tiles.map(({ name }) => name),
  );
  const tops = groups.map(({ top }) => top);
  expect(tops).toEqual(tops.toSorted((a, b) => a - b));
  expect(dense).toBe(false);
});

test("tiles keep their columns and place from 1343 to 1344 pixels", async ({
  page,
}) => {
  // Start at the first width so the tablet sidebar isn't expanding while the phone test measures.
  await page.setViewportSize({ width: 1343, height: 900 });
  await logIn(page);
  await expect(page.getByRole("button", { name: "Hide menu" })).toBeVisible();
  await expect(
    page.locator("main li [data-opens][title=Miniflux]").first(),
  ).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => {}));
  const at = async (width: number) => {
    await page.setViewportSize({ width, height: 900 });
    return page.evaluate(() => {
      const grid = document.querySelector("section:has([data-opens]) ul")!;
      const tile = [...document.querySelectorAll("li:has([data-opens])")].find(
        (one) => one.querySelector('[title="Miniflux"]'),
      )!;
      const { top, left } = tile.getBoundingClientRect();
      return {
        columns: getComputedStyle(grid).gridTemplateColumns.split(" ").length,
        top: Math.round(top),
        left: Math.round(left),
      };
    });
  };
  const before = await at(1343);
  const after = await at(1344);
  expect(after.columns).toBe(before.columns);
  expect(Math.abs(after.top - before.top)).toBeLessThanOrEqual(2);
  expect(Math.abs(after.left - before.left)).toBeLessThanOrEqual(2);
});

test("tile names are complete, and Home has no descriptions", async ({
  page,
}) => {
  await logIn(page);
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const clipped = await page.evaluate(() =>
      [
        ...document.querySelectorAll<HTMLElement>("main li [data-opens]"),
      ].flatMap((link) => {
        const style = getComputedStyle(link);
        const clamp =
          style.getPropertyValue("-webkit-line-clamp") ||
          style.getPropertyValue("line-clamp");
        const cut =
          (clamp !== "" && clamp !== "none") ||
          style.textOverflow === "ellipsis" ||
          link.scrollWidth > link.clientWidth + 1 ||
          link.scrollHeight > link.clientHeight + 1;
        return cut ? [link.getAttribute("title")] : [];
      }),
    );
    expect.soft(clipped, `${width} px`).toEqual([]);
    await expect(page.getByText("Films, series and music")).toHaveCount(0);
  }
});

test("moving a shortcut gives focus back before the next keystroke", async ({
  page,
}) => {
  await page.clock.install();
  await logIn(page, "/home/edit");
  const router = page.getByRole("button", { name: "Move Router", exact: true });
  await router.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Move Router" });
  await dialog.getByRole("combobox", { name: "Section" }).selectOption({
    label: "Files",
  });
  // A second keypress can arrive before the browser paints another frame.
  await page.clock.pauseAt((await page.evaluate(() => Date.now())) + 1000);
  await dialog.getByRole("button", { name: "Move item" }).press("Enter");
  await expect(router).toBeFocused();
  const save = page.getByRole("button", { name: "Save layout" });
  await save.focus();
  await page.clock.runFor(100);
  await expect(save).toBeFocused();
});

test("a slow save does not reopen Home after leaving the editor", async ({
  page,
}) => {
  const saved = Promise.withResolvers<void>();
  await page.route("**/api/profile/home", async (route) => {
    const { sections } = route.request().postDataJSON();
    await saved.promise;
    await route.fulfill({ json: { revision: 1, sections } });
  });
  await logIn(page, "/home/edit");
  await page.getByRole("button", { name: "Edit Files section" }).click();
  const dialog = page.getByRole("dialog", { name: "Edit section" });
  await dialog.getByRole("textbox").fill("My files");
  await dialog.getByRole("button", { name: "Apply changes" }).click();
  const request = page.waitForRequest("**/api/profile/home");
  await page.getByRole("button", { name: "Save layout" }).click();
  await request;
  await page
    .getByRole("navigation", { name: "Main" })
    .getByRole("link", { name: "Apps", exact: true })
    .click();
  await expect(title(page, "Apps")).toBeVisible();
  const response = page.waitForResponse("**/api/profile/home");
  saved.resolve();
  await response;
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(title(page, "Apps")).toBeVisible();
});
