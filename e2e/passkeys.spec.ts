import AxeBuilder from "@axe-core/playwright";
import type { Page, Route } from "@playwright/test";
import { expect, logIn, test, title } from "./app.ts";

/** Gives the browser a pretend fingerprint reader, which agrees to everything. */
async function addAuthenticator(page: Page) {
  const browser = await page.context().newCDPSession(page);
  await browser.send("WebAuthn.enable");
  const { authenticatorId } = await browser.send(
    "WebAuthn.addVirtualAuthenticator",
    {
      options: {
        protocol: "ctap2",
        ctap2Version: "ctap2_1",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    },
  );
  return {
    /** Whether the finger is the right one. */
    verify: (isUserVerified: boolean) =>
      browser.send("WebAuthn.setUserVerified", {
        ...{ authenticatorId, isUserVerified },
      }),
    credentials: async () =>
      (await browser.send("WebAuthn.getCredentials", { authenticatorId }))
        .credentials,
  };
}

/** Then only the button asks for a passkey. */
const suggestNothing = (page: Page) =>
  page.addInitScript(() => {
    PublicKeyCredential.isConditionalMediationAvailable = async () => false;
  });

const login = (page: Page) => page.getByRole("region", { name: "Login" });

async function addPasskey(page: Page, name: string) {
  await login(page).getByRole("button", { name: "Add passkey" }).click();
  const dialog = page.getByRole("dialog", { name: "Add passkey" });
  await dialog.getByLabel("Password").fill("snakeden-sample");
  await dialog.getByLabel("Name of the passkey").fill(name);
  await dialog.getByRole("button", { name: "Add passkey" }).click();
  await expect(page.getByText("Passkey added")).toBeVisible();
  await expect(dialog).toBeHidden();
  await expect(login(page).getByText(name)).toBeVisible();
}

async function choose(page: Page, name: string, action: string) {
  await page
    .getByRole("button", { name: `More for the passkey ${name}` })
    .click();
  await page.getByRole("menuitem", { name: action }).click();
}

const button = (page: Page) =>
  page.getByRole("button", { name: "Use passkey" });

const settingsTab = (page: Page, name: "General" | "Access") =>
  page
    .getByRole("navigation", { name: "Settings sections" })
    .getByRole("link", { name, exact: true });

async function checkAccess(page: Page) {
  await page.evaluate(() =>
    Promise.allSettled(document.getAnimations().map((one) => one.finished)),
  );
  const { violations } = await new AxeBuilder({ page }).analyze();
  expect(violations.map(({ id }) => id)).toEqual([]);
}

// Both sizes share one den, so each has a name of its own.
const nameFor = (what: string) => `${what} of ${test.info().project.name}`;

test("a passkey is added, renamed, used and removed", async ({ page }) => {
  const name = nameFor("Key");
  await suggestNothing(page);
  const { credentials } = await addAuthenticator(page);
  await logIn(page, "/settings/access");

  await login(page).getByRole("button", { name: "Add passkey" }).click();
  const dialog = page.getByRole("dialog", { name: "Add passkey" });
  await expect(dialog.getByLabel("Password")).toBeFocused();
  await expect(dialog.getByLabel("Name of the passkey")).toHaveValue(
    / on (Linux|Android)$/,
  );
  await dialog.getByLabel("Password").fill("wrong");
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("alert")).toContainText("isn't right");
  await checkAccess(page);
  expect(await credentials()).toHaveLength(0);
  await dialog.getByRole("button", { name: "Cancel" }).click();

  await addPasskey(page, name);
  await expect(
    login(page).getByRole("listitem").filter({ hasText: name }),
  ).toContainText("not used yet");
  expect(await credentials()).toMatchObject([
    { rpId: "localhost", isResidentCredential: true },
  ]);

  // The device has one already, and says so instead of making another.
  await login(page).getByRole("button", { name: "Add passkey" }).click();
  await dialog.getByLabel("Password").fill("snakeden-sample");
  await page.keyboard.press("Enter");
  await expect(dialog.getByRole("alert")).toContainText("already");
  await dialog.getByRole("button", { name: "Cancel" }).click();

  const better = nameFor("Fingerprint");
  await choose(page, name, "Rename passkey");
  await page.getByRole("dialog").getByLabel("Name").fill(better);
  await page.keyboard.press("Enter");
  await expect(login(page).getByText(better)).toBeVisible();

  await checkAccess(page);

  await settingsTab(page, "General").click();
  const logOut = page.getByRole("button", { name: "Log out" });
  await expect(logOut).toBeVisible();
  await logOut.click();
  await expect(button(page)).toBeVisible();
  await checkAccess(page);
  await button(page).click();
  await expect(title(page, "Settings")).toBeVisible();
  await settingsTab(page, "Access").click();
  await expect(
    login(page).getByRole("listitem").filter({ hasText: better }),
  ).toContainText("last used just now");

  // It has opened this session, which ends with it.
  await choose(page, better, "Remove passkey");
  const question = page.getByRole("alertdialog");
  await expect(question).toContainText("this one too");
  await question.getByRole("button", { name: "Remove passkey" }).click();
  await expect(title(page, "Log in to SnakeDen")).toBeVisible();
  await expect(page.getByText("Your login has ended.")).toBeVisible();
  await logIn(page, "/settings/access");
  await expect(login(page).getByText("Password").first()).toBeVisible();
  await expect(login(page).getByText(better)).toBeHidden();
});

test("the keyboard keeps its place after a removal, and nothing else ends", async ({
  page,
}) => {
  const name = nameFor("Removed");
  await suggestNothing(page);
  await addAuthenticator(page);
  await logIn(page, "/settings/access");
  await addPasskey(page, name);
  const more = page.getByRole("button", {
    name: `More for the passkey ${name}`,
  });
  const question = page.getByRole("alertdialog");

  await choose(page, name, "Remove passkey");
  await expect(question).not.toContainText("this one too");
  await question.getByRole("button", { name: "Cancel" }).press("Enter");
  await expect(more).toBeFocused();

  await choose(page, name, "Remove passkey");
  await question.getByRole("button", { name: "Remove passkey" }).press("Enter");
  await expect(more).toBeHidden();
  await expect(
    login(page).getByRole("button", { name: "Add passkey" }),
  ).toBeFocused();
});

test("closing the dialog stops the passkey, whatever the device still does", async ({
  page,
}) => {
  // Some devices and password managers go on after a page has given up.
  await page.addInitScript(() => {
    const create = navigator.credentials.create.bind(navigator.credentials);
    navigator.credentials.create = async (options) => {
      Object.assign(globalThis, { signal: options?.signal });
      await new Promise((resolve) => setTimeout(resolve, 1000));
      const made = await create({ ...options, signal: undefined });
      Object.assign(globalThis, { isMade: true });
      return made;
    };
  });
  await addAuthenticator(page);
  await logIn(page, "/settings/access");
  let sent = 0;
  await page.route("**/api/passkeys/add", (route) => {
    sent++;
    return route.continue();
  });
  await login(page).getByRole("button", { name: "Add passkey" }).click();
  const dialog = page.getByRole("dialog", { name: "Add passkey" });
  await dialog.getByLabel("Password").fill("snakeden-sample");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => "signal" in globalThis);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
  const isStopped = () =>
    (globalThis as unknown as { signal: AbortSignal }).signal.aborted;
  expect(await page.evaluate(isStopped)).toBe(true);
  await page.waitForFunction(() => "isMade" in globalThis);
  await page.waitForTimeout(300);
  expect(sent).toBe(0);
  await expect(page.getByText("Passkey added")).toBeHidden();
});

test("a name of spaces is refused before the device makes a passkey", async ({
  page,
}) => {
  const { credentials } = await addAuthenticator(page);
  await logIn(page, "/settings/access");
  await login(page).getByRole("button", { name: "Add passkey" }).click();
  const dialog = page.getByRole("dialog", { name: "Add passkey" });
  await dialog.getByLabel("Password").fill("snakeden-sample");
  const name = dialog.getByLabel("Name of the passkey");
  // The second one looks empty, too.
  for (const text of ["   ", "\u2060"]) {
    await name.fill(text);
    await name.press("Enter");
    await expect(dialog.getByRole("alert")).toContainText(
      "Give the passkey a name",
    );
  }
  expect(await credentials()).toHaveLength(0);
});

test("the browser offers a passkey in the field for the password", async ({
  page,
}) => {
  const name = nameFor("Suggestion");
  await addAuthenticator(page);
  await logIn(page, "/settings/access");
  await addPasskey(page, name);
  await page.context().clearCookies();
  await page.goto("/apps");
  // The pretend device accepts the suggestion by itself.
  await expect(title(page, "Apps")).toBeVisible();
  await page.goto("/settings/access");
  await expect(
    login(page).getByRole("listitem").filter({ hasText: name }),
  ).toContainText("last used");
  await page.request.post("/api/logout", {
    headers: { origin: new URL(page.url()).origin },
  });
});

test("a passkey that doesn't work leaves the password", async ({ page }) => {
  const name = nameFor("Lost");
  await suggestNothing(page);
  const { verify } = await addAuthenticator(page);
  await logIn(page, "/settings/access");
  await addPasskey(page, name);
  await page.context().clearCookies();
  await page.goto("/settings/access");

  await verify(false);
  await expect(button(page)).toBeVisible();
  // Safari shows its question only when nothing comes between the click and the browser. So a click
  // must not need an answer of the den first.
  const path = "**/api/login/passkey/begin";
  await page.route(path, (route) => route.abort());
  await button(page).press("Enter");
  await expect(page.getByRole("alert")).toContainText("No passkey was used");
  await expect(button(page)).toBeFocused();
  await page.unroute(path);
  await verify(true);

  // Somebody has removed it on another device meanwhile.
  const { request } = page;
  const headers = { origin: new URL(page.url()).origin };
  await request.post("/api/login", {
    headers,
    data: { password: "snakeden-sample" },
  });
  const { passkeys } = (await (await request.get("/api/passkeys")).json()) as {
    passkeys: { id: string; name: string }[];
  };
  // Another one stays, or the page would not offer any.
  const { id } = passkeys.find((one) => one.name === name)!;
  await request.post("/api/passkeys/remove", { headers, data: { id } });
  await page.context().clearCookies();
  await button(page).click();
  await expect(page.getByRole("alert")).toContainText(
    /doesn't have this passkey anymore|has no passkeys anymore/,
  );

  await page.getByLabel("Password", { exact: true }).fill("snakeden-sample");
  await page.keyboard.press("Enter");
  await expect(title(page, "Settings")).toBeVisible();
});

test("the button is there again after a moment without the den", async ({
  page,
}) => {
  await page.clock.install();
  await suggestNothing(page);
  await addAuthenticator(page);
  await logIn(page, "/settings/access");
  await addPasskey(page, nameFor("Away"));
  await page.context().clearCookies();
  const path = "**/api/login/passkey/begin";
  let refused = 0;
  const refuse = (route: Route) => {
    refused++;
    return route.abort();
  };

  // The first question gets no answer.
  await page.route(path, refuse);
  await page.goto("/apps");
  await expect(title(page, "Log in to SnakeDen")).toBeVisible();
  await expect.poll(() => refused).toBe(1);
  await expect(button(page)).toBeHidden();
  await page.unroute(path);
  await page.clock.runFor(6_000);
  await expect(button(page)).toBeVisible();

  // Neither does a later one, and the button stays.
  await page.route(path, refuse);
  await page.clock.runFor(10 * 60_000 + 1_000);
  await expect.poll(() => refused).toBeGreaterThan(1);
  await expect(button(page)).toBeVisible();
  await page.unroute(path);
  await page.clock.runFor(6_000);
  await button(page).click();
  await expect(title(page, "Apps")).toBeVisible();
});

test("a browser without passkeys gets no button for them", async ({ page }) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(globalThis, "PublicKeyCredential");
  });
  await page.goto("/settings");
  await expect(page.getByRole("button", { name: "Log in" })).toBeVisible();
  await expect(button(page)).toBeHidden();
  await logIn(page, "/settings/access");
  await expect(login(page)).toContainText("doesn't support passkeys");
  await expect(
    login(page).getByRole("button", { name: "Add passkey" }),
  ).toBeHidden();
});

test("the passkey dialog can be read and canceled in mobile landscape", async ({
  page,
  isMobile,
}) => {
  test.skip(!isMobile);
  await page.setViewportSize({ width: 568, height: 320 });
  await logIn(page, "/settings/access");
  await login(page).getByRole("button", { name: "Add passkey" }).click();
  const dialog = page.getByRole("dialog", { name: "Add passkey" });
  await dialog.getByLabel("Password").fill("wrong");
  await page.keyboard.press("Enter");
  const alert = dialog.getByRole("alert");
  await expect(alert).toContainText("isn't right");
  for (const part of [
    dialog.getByRole("heading", { name: "Add passkey" }),
    alert,
    dialog.getByRole("button", { name: "Cancel" }),
    dialog.getByRole("button", { name: "Add passkey" }),
  ]) {
    await expect(part).toBeInViewport({ ratio: 1 });
  }
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(dialog).toBeHidden();
});
