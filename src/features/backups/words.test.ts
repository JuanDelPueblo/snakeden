import { expect, test } from "bun:test";
import type { BackupItem } from "@/core/types.ts";
import { isUnprotected, missingIn, newPassword, noteOf } from "./words.ts";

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

test("the note for a password manager has both, and what comes back must have both too", () => {
  const signIn = '[drive]\ntype = drive\ntoken = {"access_token":"a b"}\n';
  const both = { password: "abcd-efgh", signIn };
  const note = noteOf("Home server", both);
  expect(note).toStartWith("Backups of Home server\n");
  expect(missingIn(note, both)).toBeUndefined();
  // Some password managers make one line of it.
  expect(missingIn(note.replaceAll("\n", " "), both)).toBeUndefined();
  expect(missingIn(note.replaceAll("\n", "\r\n"), both)).toBeUndefined();
  expect(missingIn("", both)).toBe("password");
  expect(missingIn("abcd-efgh", both)).toBe("signIn");
  expect(missingIn(signIn, both)).toBe("password");

  expect(noteOf("Home server", { password: "abcd-efgh" })).toBe("abcd-efgh");
  expect(missingIn(" abcd-efgh ", { password: "abcd-efgh" })).toBeUndefined();
  expect(noteOf("Home server", { signIn })).toBe(signIn.trim());
  expect(missingIn(signIn, { signIn })).toBeUndefined();
  expect(missingIn("anything", {})).toBeUndefined();
});
