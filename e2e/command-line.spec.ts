import type { APIRequestContext } from "@playwright/test";
import { newKey } from "../src/core/key-text.ts";
import { expect, logIn, test, title } from "./app.ts";

/** Does what "snakeden login" does on another computer. */
async function askForKey(
  request: APIRequestContext,
  baseURL: string,
  name: string,
) {
  const key = newKey();
  const reply = await request.post("/api/keys/ask", {
    headers: { origin: baseURL, authorization: `Bearer ${key}` },
    data: { name },
  });
  const { code } = (await reply.json()) as { code: string };
  return {
    code,
    get: (path: string) =>
      request.get(path, { headers: { authorization: `Bearer ${key}` } }),
  };
}

test("a computer gets a key for the command line, and loses it again", async ({
  page,
  request,
  baseURL,
  isMobile,
}) => {
  // The desktop and the phone run at the same time and share one den.
  const name = isMobile ? "Phone laptop" : "Desktop laptop";
  const computer = await askForKey(request, baseURL!, name);
  await logIn(page, "/settings");
  await page
    .getByRole("navigation", { name: "Settings sections" })
    .getByRole("link", { name: "Access", exact: true })
    .click();
  await page.getByRole("link", { name: "Command line" }).click();
  await expect(title(page, "Command line")).toBeFocused();
  await expect(page.getByText("/command/install.sh | sh")).toBeVisible();

  const code = page.getByLabel("Code");
  await code.fill("bbbb-bbbb");
  await code.press("Enter");
  await expect(page.getByRole("alert")).toContainText("No computer waits");
  await expect(code).toBeFocused();
  // Nobody has to type the line or the capitals.
  await code.fill(computer.code.replace("-", "").toLowerCase());
  await page.getByRole("button", { name: "Check code" }).click();
  const card = page.getByRole("region", { name: `Allow ${name}?` });
  await expect(card).toContainText(computer.code);
  // It has ended before anybody agreed.
  await page.route("**/api/keys/allow", (route) =>
    route.fulfill({ status: 404, json: { problem: "It has ended." } }),
  );
  await card.getByRole("button", { name: "Allow computer" }).click();
  await expect(page.getByRole("alert")).toContainText("It has ended.");
  await expect(code).toBeFocused();
  await page.unroute("**/api/keys/allow");
  await code.fill(computer.code);
  await code.press("Enter");
  await expect(card.getByLabel("Can only look")).toBeFocused();
  await expect(card.getByLabel("Can only look")).toBeChecked();
  await page.keyboard.press("ArrowDown");
  await expect(card.getByLabel("Can also make changes")).toBeChecked();
  await card.getByRole("button", { name: "Allow computer" }).click();

  await expect(page.getByText(`${name} can use SnakeDen now`)).toBeVisible();
  const row = page.getByRole("listitem").filter({ hasText: name });
  await expect(row).toContainText("Can also make changes");
  await expect(row).toContainText(/Added .*, not used yet/);
  expect((await computer.get("/api/operations")).status()).toBe(200);
  expect((await computer.get("/api/keys")).status()).toBe(403);

  await row.getByRole("button", { name: `Remove key of ${name}` }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Remove key" })
    .click();
  await expect(row).toHaveCount(0);
  expect((await computer.get("/api/operations")).status()).toBe(401);
});

test("the address from the terminal leads to the question", async ({
  page,
  request,
  baseURL,
  isMobile,
}) => {
  const name = isMobile ? "Phone stranger" : "Desktop stranger";
  const { code, get } = await askForKey(request, baseURL!, name);
  await logIn(page, `/settings/command-line?code=${code}`);
  const card = page.getByRole("region", { name: `Allow ${name}?` });
  await expect(card).toContainText(code);
  await card.getByRole("button", { name: "Refuse computer" }).click();
  await expect(page.getByText(`${name} was refused`)).toBeVisible();
  await expect(page.getByLabel("Code")).toHaveValue("");
  await expect(page).toHaveURL(/command-line$/);
  expect(await (await get("/api/keys/own")).json()).toEqual({
    state: "refused",
  });
});

test("how to set up a computer comes first until there is one", async ({
  page,
}) => {
  const key = {
    ...{ id: "one", name: "Laptop", rights: "look" },
    addedAt: new Date().toISOString(),
  };
  let keys: object[] = [];
  await page.route("**/api/keys", (route) =>
    route.fulfill({
      json: { keys, install: "curl example | sh", logIn: "snakeden login" },
    }),
  );
  await logIn(page, "/settings/command-line");
  const headings = page.getByRole("main").getByRole("heading", { level: 2 });
  const [setUp, logInOne, all] = [
    "Set up a computer",
    "Log in a computer",
    "Computers",
  ];
  await expect(headings).toHaveText([setUp, logInOne, all]);
  // Whoever has a code has the program.
  await page.goto("/settings/command-line?code=bbbb-bbbb");
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(headings).toHaveText([logInOne, all, setUp]);
  // Its place stays when the code has left the address, before the list has the new computer.
  await page.route("**/api/keys/find", (route) =>
    route.fulfill({ json: { code: "BBBB-BBBB", name: "Laptop" } }),
  );
  await page.route("**/api/keys/allow", (route) => {
    keys = [key];
    return route.fulfill({ status: 204 });
  });
  await page.reload();
  const [wait, goOn] = [Promise.withResolvers<void>(), "**/api/keys"];
  await expect(headings).toHaveText(["Allow Laptop?", all, setUp]);
  await page.route(goOn, async (route) => {
    await wait.promise;
    await route.fallback();
  });
  await page.getByRole("button", { name: "Allow computer" }).click();
  await expect(page).toHaveURL(/command-line$/);
  await expect(headings).toHaveText([logInOne, all, setUp]);
  wait.resolve();
  await expect(page.getByRole("listitem")).toContainText("Laptop");
  await expect(headings).toHaveText([logInOne, all, setUp]);
  await page.goto("/settings/command-line");
  await expect(headings).toHaveText([logInOne, all, setUp]);
});
