import AxeBuilder from "@axe-core/playwright";
import type { Page } from "@playwright/test";
import { expect } from "./app.ts";

export async function check(page: Page, what: string, without: string[] = []) {
  // Measure the final colors after transitions finish or are canceled.
  await page.evaluate(() =>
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
