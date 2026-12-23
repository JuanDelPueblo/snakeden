import { expect, test } from "bun:test";
import {
  commitIn,
  newestOf,
  newestTag,
  refRule,
  repoRule,
  tagOf,
} from "./source.ts";

test("the newest tag is the highest version, and tries don't count", () => {
  expect(newestOf(["v1.9.0", "v1.10.0", "v1.2", "v2.0.0-beta.1"])).toBe(
    "v1.10.0",
  );
  expect(newestOf(["1.0", "v3", "2.9.9.9", "nightly"])).toBe("v3");
  expect(newestOf(["main", "latest"])).toBeUndefined();
});

test("the version of a branch leads back to its commit", () => {
  const commit = "0a1b2c3d4e5f67890123456789012345678901ab";
  const tag = tagOf(commit, new Date("2026-03-04T23:59:00Z"));
  expect(tag).toBe("20260304-0a1b2c3d4e5f");
  expect(commit).toStartWith(commitIn(tag)!);
  expect(commitIn(commit)).toBe(commit);
  expect(commitIn("main")).toBeUndefined();
});

test("only an address on the internet can be a repo, without a password", () => {
  for (const repo of [
    "https://github.com/owner/project",
    "https://git.example.com:8443/a/b.git",
  ]) {
    expect(repoRule.is(repo)).toBeTrue();
  }
  for (const repo of [
    ...["git@github.com:owner/project", "http://git.example.com/a"],
    ...["https://token@github.com/a/b", "file:///etc", "https://a.b/../c"],
    ...["https://a.b/c?d=e", "-oProxyCommand=x", "ext::sh -c id"],
  ]) {
    expect(repoRule.is(repo)).toBeFalse();
  }
});

test("a ref is a branch or the newest tag, and nothing that Git could take for more", () => {
  for (const ref of ["main", "release/1.x", newestTag]) {
    expect(refRule.is(ref)).toBeTrue();
  }
  for (const ref of ["--upload-pack=x", "a..b", "a b", "main:x", "/a", "a/"]) {
    expect(refRule.is(ref)).toBeFalse();
  }
});
