import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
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
  await logIn(page, "/settings");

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

  await page.getByRole("button", { name: "Log out" }).click();
  await expect(button(page)).toBeVisible();
  await checkAccess(page);
  await button(page).click();
  await expect(title(page, "Settings")).toBeVisible();
  await expect(
    login(page).getByRole("listitem").filter({ hasText: better }),
  ).toContainText("last used just now");

  await choose(page, better, "Remove passkey");
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Remove passkey" })
    .click();
  await expect(login(page).getByText(better)).toBeHidden();
});

test("the browser offers a passkey in the field for the password", async ({
  page,
}) => {
  const name = nameFor("Suggestion");
  await addAuthenticator(page);
  await logIn(page, "/settings");
  await addPasskey(page, name);
  await page.context().clearCookies();
  await page.goto("/apps");
  // The pretend device accepts the suggestion by itself.
  await expect(title(page, "Apps")).toBeVisible();
  await page.goto("/settings");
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
  await logIn(page, "/settings");
  await addPasskey(page, name);
  await page.context().clearCookies();
  await page.goto("/settings");

  await verify(false);
  await button(page).click();
  await expect(page.getByRole("alert")).toContainText("use your password");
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

test("a browser without passkeys gets no button for them", async ({ page }) => {
  await page.addInitScript(() => {
    Reflect.deleteProperty(globalThis, "PublicKeyCredential");
  });
  await page.goto("/settings");
  await expect(page.getByRole("button", { name: "Log in" })).toBeVisible();
  await expect(button(page)).toBeHidden();
  await logIn(page, "/settings");
  await expect(login(page)).toContainText("doesn't support passkeys");
  await expect(
    login(page).getByRole("button", { name: "Add passkey" }),
  ).toBeHidden();
});
