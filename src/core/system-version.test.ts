import { expect, test } from "bun:test";
import { describeVersion } from "./system-version.ts";

test.each([
  ["20261212", "December 12, 2026"],
  ["20260301.0", "March 1, 2026"],
  ["20261212.1", "December 12, 2026 (2)"],
  ["20260231", "20260231"],
  ["10.3.20261222.0", "10.3.20261222.0"],
  ["48e5297b480d", "48e5297b480d"],
])("%s is called %s", (version, name) => {
  expect(describeVersion(version)).toBe(name);
});
