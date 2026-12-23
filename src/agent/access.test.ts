import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Access } from "./access.ts";

const url = "https://git.example.com/sam/config.git";
let folder: string;
let login: string;
let access: Access;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "access-"));
  login = join(folder, "docker", "config.json");
  access = new Access(folder, login);
});
afterEach(() => rmSync(folder, { recursive: true }));

const modeOf = (path: string) => statSync(path).mode & 0o777;
const logins = () => JSON.parse(readFileSync(login, "utf8"));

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

test("signs in to a registry and leaves other logins alone", () => {
  const own = { auths: { "quay.io": { auth: "b3du" } }, credsStore: "x" };
  mkdirSync(dirname(login));
  writeFileSync(login, JSON.stringify(own));
  access.update({ registry: { host: "ghcr.io", user: "sam", token: "t" } });
  const auth = Buffer.from("sam:t").toString("base64");
  expect(logins()).toEqual({
    ...own,
    auths: { ...own.auths, "ghcr.io": { auth } },
  });
  expect(modeOf(login)).toBe(0o600);

  access.update({ registry: { host: "docker.io", user: "sam", token: "t" } });
  expect(Object.keys(logins().auths)).toEqual([
    "quay.io",
    "https://index.docker.io/v1/",
  ]);
  access.forget();
  expect(logins()).toEqual(own);
});
