import { expect, test } from "bun:test";
import { isTag, newerTags } from "./newer-tags.ts";

const next = (tag: string, ...all: string[]) => newerTags(tag, all).next;

test("the highest version of the same kind comes next", () => {
  expect(next("v3.8.3", "v3.8.4", "v3.10.0", "v3.9.9")).toBe("v3.10.0");
  expect(next("0.1.99", "0.1.100", "0.1.213", "0.1.21")).toBe("0.1.213");
  expect(next("1.8.1.3", "1.8.1.10", "1.8.1.4")).toBe("1.8.1.10");
  expect(next("2.1.1-stable", "2.1.2-stable", "2.2.0", "2.2.0-beta")).toBe(
    "2.1.2-stable",
  );
  // The number of a build, and one that goes up with something below the image.
  expect(next("0.1.1-1", "0.1.1-12", "0.1.1-2")).toBe("0.1.1-12");
  expect(next("18.4-alpine3.20", "18.4-alpine3.21", "18.5")).toBe(
    "18.4-alpine3.21",
  );
});

test("versions with a word in front are compared with their own kind", () => {
  expect(
    next(
      "version-4.0.20.3014",
      ...["version-4.0.20.3020", "4.0.21", "amd64-version-4.0.30.1"],
      ...["4.0.20.3014-ls300", "develop-version-4.0.99.1"],
    ),
  ).toBe("version-4.0.20.3020");
  expect(next("release-5.3.1", "release-5.3.2", "legacy-5.9.0")).toBe(
    "release-5.3.2",
  );
  expect(
    next("pr-plugins-3.1.2.4913", "pr-plugins-3.1.3.4990", "release-3.9.0.1"),
  ).toBe("pr-plugins-3.1.3.4990");
});

test("nothing leads to an older version, to a try or to another kind of tag", () => {
  for (const [tag, ...all] of [
    ["1.2.3", "1.2.2", "1.2.3", "1.2.4-rc1", "1.2.4-alpine", "latest", "2"],
    ["v1.2.3", "1.2.4", "V1.2.4"],
    ["0.1.213", "4d64c79a69d90069acc5200ae119c336f8d52bdc", "123456789"],
    // What is built each day.
    ["12.4", "20261222.1", "2026122205", "20261222.1-unstable"],
  ] as const) {
    expect(newerTags(tag, all)).toEqual({});
  }
  expect(newerTags("latest", ["1.0.0"])).toEqual({});
  expect(newerTags("stable", ["stable-2"])).toEqual({});
});

test("a zero at the end can be missing, but a tag that moves on isn't a version", () => {
  expect(next("12.4", "12.4.1")).toBe("12.4.1");
  expect(next("12.4.1", "12.5")).toBe("12.5");
  // Here "1.28" is whatever is newest of 1.28.
  expect(next("1.27.3", "1.28", "1.28.0")).toBe("1.28.0");
  expect(next("1.27.3", "1.28", "1.28.0", "1.28.1")).toBe("1.28.1");
  expect(newerTags("17", ["18", "17.2", "18.1"])).toEqual({ major: "18" });
});

test("a step to another first number is told apart", () => {
  expect(newerTags("v5.9.1", ["v5.9.2", "v6.0.0", "v7.1.0"])).toEqual({
    ...{ next: "v5.9.2", major: "v7.1.0" },
  });
});

test("what an image is built on stays the same", () => {
  expect(newerTags("0.8.1-pg16", ["0.8.1-pg17", "0.9.0-pg17"])).toEqual({});
  expect(next("0.8.0-pg16", "0.8.1-pg16", "0.8.1-pg17")).toBe("0.8.1-pg16");
  expect(next("1.2.0-debian-12-r5", "1.2.0-debian-12-r6")).toBe(
    "1.2.0-debian-12-r6",
  );
  expect(newerTags("1.2.0-debian-12-r5", ["1.2.1-debian-13-r0"])).toEqual({});
  expect(next("5.1.2-r1-ls99", "5.1.2-r2-ls100")).toBe("5.1.2-r2-ls100");
  // Here the version itself comes last.
  const all = ["pg16-v0.4.0", "pg16-v1.0.0"];
  expect(newerTags("pg16-v0.3.0", all)).toEqual({
    ...{ next: "pg16-v0.4.0", major: "pg16-v1.0.0" },
  });
});

test("a letter after the version is no try", () => {
  expect(newerTags("1.1.1a", ["1.1.1", "1.1.0", "1.1.1b"])).toEqual({});
  expect(next("1.2b3", "1.2b4", "1.2")).toBe("1.2");
});

test("who tries a version gets the next try, and then the version itself", () => {
  expect(next("v2.0.0-beta.1", "v2.0.0-beta.10", "v2.0.0-beta.2")).toBe(
    "v2.0.0-beta.10",
  );
  const out = ["v2.0.0-beta.2", "v2.0.0"];
  expect(next("v2.0.0-beta.1", ...out)).toBe("v2.0.0");
  expect(next("v2.0.0-rc1", "v1.9.9")).toBeUndefined();
});

test("a version with a date and a commit comes once a week", () => {
  const now = "2026.12.22-3d7dbb6a3";
  expect(next(now, "2026.12.22-aaaaaaaa1", "2026.12.28-aaaaaaaa1")).toBe(
    undefined,
  );
  expect(next(now, "2026.12.29-aaaaaaaa1", "2026.12.23-bbbbbbbb1")).toBe(
    "2026.12.29-aaaaaaaa1",
  );
  // Without a commit, somebody has decided that it's a release.
  expect(next("2026.12.0", "2026.12.1")).toBe("2026.12.1");
});

test("a registry can't put anything but a tag into a file", () => {
  const bad = [
    "1.2.4\n    privileged: true",
    "1.2.4 # x",
    "1.2.4@sha256:0",
    "../1.2.4",
    `1.2.${"4".repeat(130)}`,
    "1.2.4\u202e",
    "",
  ];
  for (const one of bad) {
    expect(isTag(one)).toBeFalse();
    expect(newerTags("1.2.3", [one])).toEqual({});
  }
  expect(isTag(5)).toBeFalse();
  // Longer than any number that a computer counts exactly.
  expect(next("1.0.9007199254740993", "1.0.9007199254740992")).toBeUndefined();
});
