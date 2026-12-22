import { expect, logIn, test } from "./app.ts";

test("the theme follows the device until the person chooses one", async ({
  page,
}) => {
  const root = page.locator("html");
  await page.emulateMedia({ colorScheme: "dark" });
  await logIn(page, "/settings");
  await expect(root).toHaveClass("dark");
  await page.emulateMedia({ colorScheme: "light" });
  await expect(root).toHaveClass("light");

  await page.getByText("Dark", { exact: true }).click();
  await expect(root).toHaveClass("dark");
  await page.reload();
  await expect(page.getByRole("radio", { name: "Dark" })).toBeChecked();
  await expect(root).toHaveClass("dark");

  await page.getByText("Same as this device").click();
  await expect(root).toHaveClass("light");
});
