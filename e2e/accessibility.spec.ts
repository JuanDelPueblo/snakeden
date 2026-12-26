import AxeBuilder from "@axe-core/playwright";
import type { Locator, Page } from "@playwright/test";
import type { NotificationSource } from "../src/features/notifications/shared.ts";
import { expect, finger, logIn, test, tileOf } from "./app.ts";

/** A test for each group, so that they run next to each other and one that fails says where. */
const pages: Record<string, string[]> = {
  "the rest": [
    "/",
    "/config",
    "/activity",
    "/inbox",
    "/home/edit",
    "/activity/problems",
    "/activity/history",
    "/no/such/page",
  ],
  apps: [
    "/apps",
    "/apps?show=updates",
    "/apps/home-server/media",
    "/apps/home-server/nextcloud",
    "/apps/cloud-server/miniflux",
    "/apps/workshop-server/octoprint",
  ],
  "settings of apps": [
    "/apps/home-server/jellyfin/settings",
    "/apps/home-server/grafana/settings",
  ],
  installs: ["/install", "/install/paperless-ngx", "/install/own"],
  storage: [
    "/storage",
    "/storage/shares/add?machine=home-server",
    "/storage/shares/change?share=home-server%2Fshare+Photos",
  ],
  backups: [
    "/storage/backups",
    "/storage/backups/add?machine=home-server",
    "/storage/backups/select?machine=home-server",
    "/storage/backups/vm?id=home-server%2Fhome-assistant",
    "/storage/backups/restore?machine=home-server&item=app:immich",
    "/storage/backups/restore?machine=home-server&item=app:immich&target=home-server%2FGoogle+Drive&backup=12a0c0ffee",
  ],
  VMs: [
    "/vms",
    "/vms/add",
    "/vms/home-server/home-assistant/settings",
    "/vms/home-server/home-assistant/console",
    "/vms/home-server/home-assistant",
  ],
  machines: [
    "/machines",
    "/machines/home-server",
    "/machines/home-server/storage",
    "/machines/home-server/system",
    "/machines/cloud-server",
    "/machines/garage-server",
    "/machines/workshop-server",
    "/machines/add",
    "/machines/add?machine=backup-server",
  ],
  automations: [
    "/automations",
    "/automations/add?app=home-server/immich",
    "/automations/change?automation=cloud-server%2Flinkding%2Fbuild",
  ],
  settings: [
    "/settings",
    "/settings/access",
    "/settings/notifications",
    "/settings/command-line",
  ],
  connections: [
    "/settings/connections/github",
    "/settings/connections/machine/workshop-server",
    "/settings/connections/backups/home-server/Google%20Drive",
  ],
  "all components": ["/dev/components"],
};

async function check(page: Page, what: string, without: string[] = []) {
  // A colour in the middle of a transition has a contrast that nobody will ever see.
  await page.evaluate(() =>
    // One that is cancelled is over too.
    Promise.allSettled(
      document.getAnimations().map(({ finished }) => finished),
    ),
  );
  const { violations } = await new AxeBuilder({ page })
    .disableRules(without)
    .analyze();
  const found = violations.flatMap(({ id, nodes }) =>
    nodes.map(({ target, failureSummary }) => ({ id, target, failureSummary })),
  );
  expect.soft(found, what).toEqual([]);
}

for (const theme of ["light", "dark"] as const) {
  test.describe(`in the ${theme} theme`, () => {
    test.use({ colorScheme: theme, reducedMotion: "reduce" });

    test("everyone can read the login", async ({ page }) => {
      await page.goto("/");
      await expect(
        page
          .getByRole("main")
          .getByRole("heading", { level: 1, name: "Log in to SnakeDen" }),
      ).toBeVisible();
      await check(page, "login");
    });

    for (const [name, paths] of Object.entries(pages)) {
      test(`everyone can read the pages: ${name}`, async ({ page }) => {
        test.setTimeout(45_000);
        await logIn(page, paths[0]);
        for (const path of paths) {
          await test.step(path, async () => {
            await page.goto(path);
            await expect(
              page.getByRole("heading", { level: 1 }),
            ).toBeAttached();
            // The page of all components has some that load for ever.
            if (!path.startsWith("/dev")) {
              await expect(page.getByText("Loading")).toHaveCount(0);
              await expect(page.getByText("Looking for backups")).toHaveCount(
                0,
              );
              // A button that becomes free while the check runs has half of its colour.
              await expect(
                page.getByRole("button", {
                  name: "Show older",
                  disabled: true,
                }),
              ).toHaveCount(0);
            }
            await check(page, path);
          });
        }
      });
    }

    test("everyone can read a question and the logs", async ({ page }) => {
      await logIn(page, "/apps/home-server/media");
      await page.getByRole("button", { name: "Stop app" }).click();
      await expect(page.getByRole("alertdialog")).toBeVisible();
      await check(page, "question");
      await page.keyboard.press("Escape");

      await page.getByRole("button", { name: "Show logs" }).click();
      await page.getByRole("textbox", { name: "Search the logs" }).fill("warn");
      // A thousand lines would keep the check busy for half a minute.
      await page.getByRole("button", { name: "Only matches" }).click();
      await expect(
        page.getByText(/^[\d,]+ (matches|of [\d,]+)$/),
      ).toBeVisible();
      await check(page, "logs");
    });

    test("everyone can read what opens on the way to an install", async ({
      page,
    }) => {
      await logIn(page, "/install/immich");
      await page
        .getByRole("combobox", { name: "Who can open it" })
        .selectOption("Everyone");
      await page.getByRole("button", { name: "Review install" }).click();
      const file = page.getByRole("button", { name: "compose.yaml" });
      await file.click();
      await check(page, "review of an install");
    });

    test("everyone can read menus and the search", async ({
      page,
      isMobile,
    }) => {
      await logIn(page, "/apps");
      await page.getByRole("button", { name: "More for Jellyfin" }).click();
      await expect(page.getByRole("menu")).toBeVisible();
      // An open menu stands outside the parts of the page, and takes the focus right away.
      await check(page, "menu", ["region"]);
      await page.keyboard.press("Escape");

      await page.getByRole("button", { name: /^Search/ }).click();
      await expect(page.getByRole("option").first()).toBeVisible();
      await check(page, "search");
      await page.keyboard.press("Escape");

      if (isMobile) {
        await page.getByRole("button", { name: "More", exact: true }).click();
        await expect(page.getByRole("dialog", { name: "More" })).toBeVisible();
        await check(page, "more pages");
      }
    });

    test("everyone can read the menu of a tile", async ({ page, isMobile }) => {
      await logIn(page);
      const name = "Paperless-ngx";
      await page.getByRole("button", { name: `Actions for ${name}` }).focus();
      await page.keyboard.press("Enter");
      await expect(page.getByRole("menu")).toBeVisible();
      // Axe allows the guards of the focus around an open menu only when it notices that one is open.
      await check(page, "with a button", ["region", "aria-hidden-focus"]);
      if (!isMobile) return;
      await page.keyboard.press("Escape");
      await expect(page.getByRole("menu")).toHaveCount(0);
      const { up } = await finger(page, tileOf(page, name));
      await expect(page.getByRole("dialog", { name })).toBeVisible();
      await up();
      await check(page, "with a finger");
    });

    test("everyone can read settings that somebody changes", async ({
      page,
    }) => {
      await logIn(page, "/apps/home-server/jellyfin/settings");
      await page.getByRole("button", { name: "Add setting" }).click();
      await page.getByRole("textbox", { name: "Name" }).fill("TZ");
      await page.getByRole("textbox", { name: "Value" }).fill("Etc/UTC");
      await expect(page.getByRole("alert")).toContainText(
        "already in the list",
      );
      await check(page, "a wrong setting");
      await page.getByRole("textbox", { name: "Name" }).fill("API_KEY");
      await expect(page.getByText("could read API_KEY")).toBeVisible();
      await check(page, "changed settings");
      await page.getByRole("button", { name: "Show whole file" }).click();
      await check(page, "the whole file");
    });

    test("everyone can read what opens on a machine", async ({ page }) => {
      await logIn(page, "/machines/garage-server/storage");
      await page.getByRole("button", { name: /^sda/ }).click();
      await expect(page.getByText("Serial number")).toBeVisible();
      await check(page, "an open disk");
      await page.goto("/machines/cloud-server/system");
      await page
        .getByRole("button", { name: "Restart without updating" })
        .click();
      await expect(page.getByRole("alertdialog")).toBeVisible();
      await check(page, "the question before a restart");
      await page.keyboard.press("Escape");
      await page.goto("/machines/add");
      await page.getByLabel("Name").fill("Garage server");
      await page.getByRole("button", { name: "Get command" }).click();
      await expect(page.getByRole("alert")).toBeVisible();
      await check(page, "a name that is taken");
    });

    test("everyone can read how an app sends to a topic", async ({ page }) => {
      await logIn(page, "/settings/notifications");
      await page.getByRole("button", { name: "More for cameras" }).click();
      await page.getByRole("menuitem", { name: "Connect an app" }).click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await check(page, "how an app sends to a topic");
    });

    test("everyone can read an open row", async ({ page }) => {
      await logIn(page, "/activity/history");
      await page.getByRole("button", { name: "Failed only" }).click();
      const failure = page.getByRole("button", { name: /^Couldn't/ }).first();
      await failure.click();
      await expect(failure).toHaveAttribute("aria-expanded", "true");
      await check(page, "an open row");
    });
  });
}

for (const [name, paths] of Object.entries(pages)) {
  // Nobody uses that page on a phone.
  if (name === "all components") continue;
  test(`a finger hits everything that can be tapped: ${name}`, async ({
    page,
    isMobile,
  }) => {
    test.skip(!isMobile);
    await logIn(page, paths[0]);
    for (const path of paths) {
      await page.goto(path);
      await expect(page.getByRole("heading", { level: 1 })).toBeAttached();
      await expect(page.getByText("Loading")).toHaveCount(0);
      const small = await page.evaluate(() => {
        const misses: string[] = [];
        for (const one of document.querySelectorAll<HTMLElement>(
          "a[href], button, input, [role=switch]",
        )) {
          // A finger can't do anything with a button that is turned off.
          if (one.ariaDisabled === "true") continue;
          // Some wait for a mouse or the keyboard, and let a finger through.
          if (getComputedStyle(one).pointerEvents === "none") continue;
          const box = one.getBoundingClientRect();
          if (one.closest("[aria-hidden=true]") || box.width < 2) continue;
          if (one.textContent === "Skip to content") continue;
          one.scrollIntoView({ block: "center" });
          const { left, top, width, height } = one.getBoundingClientRect();
          const x = left + width / 2;
          const y = top + height / 2;
          /** How far the element answers in one direction, which can be further than it is drawn. */
          const reach = (dx: number, dy: number) => {
            for (let far = 1; far < 44; far++) {
              const hit = document.elementFromPoint(x + dx * far, y + dy * far);
              const label = one.closest("label");
              if (!hit || !(one.contains(hit) || label?.contains(hit))) {
                return far - 1;
              }
            }
            return 44;
          };
          const wide = reach(-1, 0) + reach(1, 0) + 1;
          const high = reach(0, -1) + reach(0, 1) + 1;
          // Places between two pixels cost up to one.
          if (wide < 43 || high < 43) {
            const name = one.getAttribute("aria-label") ?? one.textContent;
            misses.push(`${name} (${wide} × ${high})`);
          }
        }
        return misses;
      });
      expect.soft(small, path).toEqual([]);
    }
  });
}

test.describe("in a contrast theme of the device", () => {
  test.use({ colorScheme: "light", reducedMotion: "reduce" });
  test.beforeEach(({ page }) => page.emulateMedia({ forcedColors: "active" }));

  /** Whether `what` looks different after `change`, with neither the mouse nor the focus on it. */
  async function shows(page: Page, what: Locator, change: () => unknown) {
    const before = await what.screenshot();
    await change();
    await page.mouse.move(0, 0);
    return !before.equals(await what.screenshot());
  }

  test("what is on, chosen or current can be seen", async ({ page }) => {
    const sources: NotificationSource[] = [
      { id: "on", name: "Turned on", push: true },
      { id: "off", name: "Turned off", push: false },
    ];
    await page.route("**/api/notifications/sources", (route) =>
      route.fulfill({ json: sources }),
    );
    await logIn(page, "/settings/notifications");
    const [on, off] = await Promise.all(
      sources.map(({ name }) =>
        page.getByRole("switch", { name }).screenshot(),
      ),
    );
    expect.soft(on!.equals(off!), "switch").toBe(false);
    await page.getByRole("link", { name: "General", exact: true }).click();
    const light = page.locator("label").filter({ hasText: "Light" });
    const choose = async () => {
      await light.click();
      await page.evaluate(() => (document.activeElement as HTMLElement).blur());
    };
    expect.soft(await shows(page, light, choose), "theme").toBe(true);
    const main = page.getByRole("navigation", { name: "Main" });
    const storage = main.getByRole("link", { name: "Storage" });
    const go = async () => {
      await storage.click();
      await expect(
        page.getByRole("heading", { level: 1, name: "Storage" }),
      ).toBeVisible();
    };
    expect.soft(await shows(page, storage, go), "current page").toBe(true);
  });

  test("the keyboard's place can be seen", async ({ page }) => {
    for (const [path, find] of [
      ["/settings/notifications", () => page.getByRole("switch").last()],
      ["/apps", () => page.getByRole("link", { name: "Grafana" })],
      ["/machines", () => page.getByRole("link", { name: "Home server" })],
      ["/", () => page.getByRole("main").getByRole("link", { name: "Router" })],
    ] as const) {
      await logIn(page, path);
      const one = find();
      await expect(one).toBeVisible();
      await page.keyboard.press("Tab");
      const looks = () => one.evaluate((e) => getComputedStyle(e).outlineStyle);
      expect.soft(await looks(), path).toBe("none");
      await one.focus();
      expect.soft(await looks(), path).toBe("solid");
    }
  });
});
