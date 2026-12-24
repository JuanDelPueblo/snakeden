import { expect, test } from "bun:test";
import {
  commitIn,
  isDateTag,
  isHigherTag,
  isRecipeTag,
  newestOf,
  nextRecipeTag,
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

test("a date is a version only when a project has no others", () => {
  expect(newestOf(["20261130", "v1.2.0", "2026-12-01", "v1.3.0"])).toBe(
    "v1.3.0",
  );
  expect(newestOf(["20251231", "20260102", "20260101"])).toBe("20260102");
  expect(newestOf(["2026-01-31", "2026-02-01"])).toBe("2026-02-01");
  // The year and the month of a release are a version like any other.
  expect(newestOf(["0.118.5", "2026.2", "2026.12.1"])).toBe("2026.12.1");
  expect(["20260102", "2026-01-02", "v20260102.1"].every(isDateTag)).toBe(true);
  expect(["v1.2.0", "2026.1", "12345678"].some(isDateTag)).toBe(false);
});

test("only a higher version is newer than another tag", () => {
  for (const [newest, other] of [
    ...[
      ["v1.10.0", "v1.9.0"],
      ["v2", "1.9"],
      ["2026-02-01", "2026-01-31"],
    ],
    // The version is out now.
    ...[
      ["v2.0.0", "v2.0.0-beta.3"],
      ["v2.0.0", "2.0.0rc1"],
    ],
  ]) {
    expect(isHigherTag(newest!, other!)).toBeTrue();
  }
  for (const [newest, other] of [
    ...[
      ["v1.9.0", "v2.0.0-beta.1"],
      ["v1.1.0", "v1.2.0"],
      ["v1.0", "v1.0.0"],
    ],
    ...[
      ["v1.0.0", "v1.0.0+build"],
      ["v1.0.0", "stable"],
      ["20260101", "20260102"],
    ],
  ]) {
    expect(isHigherTag(newest!, other!)).toBeFalse();
  }
});

test("the version of a branch leads back to its commit", () => {
  const commit = "0a1b2c3d4e5f67890123456789012345678901ab";
  const tag = tagOf(commit, new Date("2026-03-04T23:59:00Z"));
  expect(tag).toBe("20260304-0a1b2c3d4e5f");
  expect(commit).toStartWith(commitIn(tag)!);
  expect(commitIn(commit)).toBe(commit);
  expect(commitIn("main")).toBeUndefined();
});

test("the version of an image from a folder is always higher than those before", () => {
  const now = new Date("2026-12-24T23:59:00Z");
  expect(nextRecipeTag([], now)).toBe("20261224.1");
  expect(nextRecipeTag(["0"], now)).toBe("20261224.1");
  const known = ["20261224.9", "20261224.10", "20261220.40", "v2.0", "x"];
  expect(nextRecipeTag(known, now)).toBe("20261224.11");
  // The clock was wrong.
  expect(nextRecipeTag(["20270101.2"], now)).toBe("20270101.3");
  for (const before of ["0", "20261224.10", "20261220.40"]) {
    expect(isHigherTag("20261224.11", before)).toBeTrue();
  }
  // No step is a large one, because it only says a day.
  expect(isDateTag("20261224.11")).toBeTrue();
  expect(isRecipeTag("20261224")).toBeFalse();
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
