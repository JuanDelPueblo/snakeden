import type { Page } from "@playwright/test";
import type { Alert, DenState, MistakeInGit } from "../src/core/types.ts";
import { expect, logIn, speakForDen, test, title } from "./app.ts";

const alert = (id: string, more: Partial<Alert>): Alert => ({
  ...{ id: `agent:home-server/${id}`, source: "agent:home-server" },
  ...{ machineId: "home-server", level: "warning", title: id },
  since: new Date().toISOString(),
  ...more,
});
const url = "https://github.com/example/homelab/blob/main/home-server";
const inApp: MistakeInGit[] = [
  {
    ...{ path: "immich/compose.yaml", line: 12 },
    text: "An app can't use /etc of the machine. Remove this volume.",
    url: `${url}/immich/compose.yaml#L12`,
  },
  {
    ...{ path: "immich/secrets.env", kind: "missing" },
    text: "This file is missing.",
    url: "https://github.com/example/homelab/tree/main/home-server/immich",
  },
];
const inMachine: MistakeInGit[] = [
  {
    ...{ path: "machine.toml", line: 3 },
    text: '"pool" isn\'t a setting here.',
    url: `${url}/machine.toml#L3`,
  },
];
const alerts = [
  alert("git/immich", {
    appId: "home-server/immich",
    title: "Git has 2 mistakes for Immich",
  }),
  alert("git", {
    title: "machine.toml of Home server has a mistake in line 3",
  }),
];

/** What the den says now, as the page has got it. */
async function readState(page: Page): Promise<DenState> {
  return await page.evaluate(
    () =>
      new Promise<DenState>((resolve) => {
        const source = new EventSource("/api/events");
        source.onmessage = () => {};
        source.addEventListener("state", ({ data }) => {
          source.close();
          resolve(JSON.parse(data as string) as DenState);
        });
      }),
  );
}

test("a mistake in Activity leads to the affected lines in Git", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/");
  const { apps, machines } = await readState(page);
  await say("/api/events", "state", {
    alerts,
    apps: apps.map((app) =>
      app.id === "home-server/immich" ? { ...app, mistakesInGit: inApp } : app,
    ),
    machines: machines.map((machine) =>
      machine.id === "home-server"
        ? { ...machine, mistakesInGit: inMachine }
        : machine,
    ),
  });
  await page
    .getByRole("link", { name: /problems need attention in Activity/ })
    .click();
  await page.getByRole("link", { name: alerts[0]!.title }).first().click();
  await expect(title(page, "Immich")).toBeVisible();
  const main = page.getByRole("main");
  await expect(
    main.getByText("The changes in Git can't be installed"),
  ).toBeVisible();
  await expect(main.getByText(inApp[0]!.text)).toBeVisible();
  await expect(
    main.getByRole("link", { name: "immich/compose.yaml, line 12" }),
  ).toHaveAttribute("href", inApp[0]!.url!);
  await expect(
    main.getByRole("link", { name: "immich/secrets.env" }),
  ).toHaveAttribute("href", inApp[1]!.url!);

  await page.goBack();
  await page.getByRole("link", { name: alerts[1]!.title }).first().click();
  await expect(title(page, "Home server")).toBeVisible();
  await expect(main.getByText(inMachine[0]!.text)).toBeVisible();
  await expect(
    main.getByRole("link", { name: "machine.toml, line 3" }),
  ).toHaveAttribute("href", inMachine[0]!.url!);
});

test("mistakes in many apps lead to the page of the changes", async ({
  page,
}) => {
  const say = await speakForDen(page);
  await logIn(page, "/");
  const words = "12 apps for Home server have mistakes in Git";
  await say("/api/events", "state", {
    alerts: [alert("git/many", { title: words, isAboutGit: true })],
  });
  await page
    .getByRole("link", { name: /problems need attention in Activity/ })
    .click();
  await page.getByRole("link", { name: words }).first().click();
  await expect(title(page, "Config changes")).toBeVisible();
});
