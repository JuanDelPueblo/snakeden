import type { Alert } from "../src/core/types.ts";
import { expect, logIn, speakForDen, test, title } from "./app.ts";

const alert = (id: string, more: Partial<Alert>): Alert => ({
  ...{ id: `agent:home-server/${id}`, source: "agent:home-server" },
  ...{ machineId: "home-server", level: "warning", title: id },
  since: new Date().toISOString(),
  ...more,
});
const url = "https://github.com/example/homelab/blob/main/home-server";
const inApp = alert("git/immich", {
  appId: "home-server/immich",
  title: "compose.yaml of Immich has a mistake in line 12",
  text: "An app can't use /etc of the machine. Remove this volume.",
  link: { label: "Open on GitHub", url: `${url}/immich/compose.yaml#L12` },
});
const inMachine = alert("git", {
  title: "Git has 2 mistakes for Home server",
  text: 'machine.toml, line 3: "pool" isn\'t a setting here.\nfilms: This folder has no compose.yaml.',
  link: { label: "Open on GitHub", url: `${url}/machine.toml#L3` },
});

test("a mistake in Git is on Home, and its page says what is wrong and leads there", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/");
  await say("/api/events", "state", { alerts: [inApp, inMachine] });
  await page.getByRole("link", { name: inApp.title }).first().click();
  await expect(title(page, "Immich")).toBeVisible();
  const main = page.getByRole("main");
  await expect(main.getByText(inApp.title)).toBeVisible();
  await expect(main.getByText(inApp.text!)).toBeVisible();
  await expect(
    main.getByRole("link", { name: "Open on GitHub" }),
  ).toHaveAttribute("href", inApp.link!.url);

  await page.goBack();
  await page.getByRole("link", { name: inMachine.title }).first().click();
  await expect(title(page, "Home server")).toBeVisible();
  await expect(main.getByText("machine.toml, line 3")).toBeVisible();
  await expect(
    main.getByRole("link", { name: "Open on GitHub" }),
  ).toHaveAttribute("href", inMachine.link!.url);
});
