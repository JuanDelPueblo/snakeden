import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Access } from "./access.ts";

const url = "https://git.example.com/sam/config.git";
let folder: string;
let access: Access;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "access-"));
  access = new Access(folder);
});
afterEach(() => rmSync(folder, { recursive: true }));

const modeOf = (path: string) => statSync(path).mode & 0o777;

test("keeps the token in a file for root alone", () => {
  expect(access.repo()).toBeUndefined();
  expect(access.update({ repo: { url, token: "one" } })).toBe("changed");
  const tokenFile = join(folder, "repo-token");
  expect(access.repo()).toEqual({ url, tokenFile });
  expect(readFileSync(tokenFile, "utf8")).toBe("one");
  expect(modeOf(tokenFile)).toBe(0o600);
  expect(readFileSync(join(folder, "access.json"), "utf8")).not.toContain(
    "one",
  );

  expect(access.update({ repo: { url, token: "two" } })).toBe("same");
  expect(readFileSync(tokenFile, "utf8")).toBe("two");
  expect(access.update({ repo: { url } })).toBe("same");
  expect(access.repo()).toEqual({ url });
  expect(existsSync(tokenFile)).toBe(false);
});

test("a den can't lead a machine to another repo", () => {
  access.update({ repo: { url, token: "one" } });
  const other = "https://git.example.com/mallory/config.git";
  expect(access.update({ repo: { url: other, token: "x" } })).toBe(
    "other repo",
  );
  expect(access.repo()?.url).toBe(url);
  expect(readFileSync(join(folder, "repo-token"), "utf8")).toBe("one");

  access.chooseRepo(other);
  expect(access.repo()).toEqual({ url: other });
  expect(access.update({ repo: { url: other, token: "x" } })).toBe("same");
});

test("a token from setup stays until the den says the same one", () => {
  const tell = (token: string, byHand = false) =>
    access.update({ repo: { url, token } }, { byHand });
  const token = () => readFileSync(join(folder, "repo-token"), "utf8");
  tell("old");
  tell("new", true);
  tell("old");
  expect(token()).toBe("new");
  tell("new");
  tell("next");
  expect(token()).toBe("next");
});
