import { expect, test } from "bun:test";
import type { BackupItem } from "@/core/types.ts";
import { isUnprotected, newPassword } from "./words.ts";

const item = (change: Partial<BackupItem>): BackupItem => ({
  ...{ id: "app:wiki", kind: "app", name: "Wiki", copies: [], ...change },
});

test("an item needs a look when it has no good copy", () => {
  const at = "2026-01-01T00:00:00.000Z";
  expect(isUnprotected(item({}))).toBe(true);
  expect(isUnprotected(item({ copies: [{ target: "Drive" }] }))).toBe(true);
  expect(isUnprotected(item({ copies: [{ target: "Drive", at }] }))).toBe(
    false,
  );
  expect(isUnprotected(item({ isLeftOut: true }))).toBe(false);
  expect(
    isUnprotected(item({ copies: [{ target: "Drive", at }], problem: "x" })),
  ).toBe(true);
});

test("a new password is long and never the same", () => {
  const all = Array.from({ length: 50 }, newPassword);
  expect(new Set(all).size).toBe(50);
  for (const one of all) {
    expect(one).toMatch(/^([a-hjkmnp-z2-9]{4}-){6}[a-hjkmnp-z2-9]{4}$/);
  }
});
