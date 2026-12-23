import { expect, test } from "bun:test";
import {
  currentTags,
  floats,
  isTag,
  newerTags,
  versionsBehind,
} from "./newer-tags.ts";

const next = (tag: string, ...all: string[]) => newerTags(tag, all).next;

test("the highest version of the same kind comes next", () => {
  expect(newerTags("v3.8.3", ["v3.8.4", "v3.10.0", "v3.9.9"])).toEqual({
    ...{ next: "v3.8.4", minor: "v3.10.0" },
  });
  expect(next("0.1.99", "0.1.100", "0.1.213", "0.1.21")).toBe("0.1.213");
  expect(next("1.8.1.3", "1.8.1.10", "1.8.1.4")).toBe("1.8.1.10");
  expect(next("2.1.1-stable", "2.1.2-stable", "2.2.0", "2.2.0-beta")).toBe(
    "2.1.2-stable",
  );
  // The number of a build.
  const builds = ["0.1.1-1", "0.1.1-2", "0.1.1-3"];
  expect(newerTags("0.1.1-1", builds)).toEqual({ next: "0.1.1-3" });
  // Some in between are gone, so this could also be what is below.
  expect(newerTags("0.1.1-1", [...builds, "0.1.1-12"])).toEqual({
    ...{ next: "0.1.1-3", unsure: "0.1.1-12" },
  });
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

test("another count of numbers is for a person to decide", () => {
  // Others such as 12.3 have nothing below them, so these are versions.
  const all = ["12.3", "12.4", "12.4.1"];
  expect(newerTags("12.4", all)).toEqual({ unsure: "12.4.1" });
  expect(newerTags("12.4", [...all, "12.5"])).toEqual({ minor: "12.5" });
  expect(newerTags("12.4.1", ["12.3", "12.5"])).toEqual({ unsure: "12.5" });
  // Here "1.28" is whatever is newest of 1.28.
  const moving = ["1.27", "1.27.3", "1.28", "1.28.0", "1.28.1"];
  expect(newerTags("1.27.3", moving)).toEqual({ minor: "1.28.1" });
  expect(newerTags("1.27", moving)).toEqual({ minor: "1.28" });
  expect(newerTags("17", ["18", "17.2", "18.1"])).toEqual({ major: "18" });
});

test("a high number from another way to count is left out", () => {
  const old = ["14.3.9", "20.04.1", "5.14"];
  expect(newerTags("4.6.7", old)).toEqual({});
  expect(newerTags("4.6.7", [...old, "5.3.1"])).toEqual({ major: "5.3.1" });
  // A project can begin to count in years, or to leave a number out.
  expect(newerTags("9.1.0", ["26.4.1"])).toEqual({ major: "26.4.1" });
  expect(newerTags("10.11.1", ["12.0", "12.4"])).toEqual({ major: "12.4" });
});

test("the series of a database is a major version", () => {
  const all = ["8.0.41", "8.4.3"];
  for (const image of ["mysql", "docker.io/library/mysql", "x/mysql-server"]) {
    expect(newerTags("8.0.40", all, image)).toEqual({
      ...{ next: "8.0.41", major: "8.4.3" },
    });
  }
  expect(newerTags("8.0.40", all, "team/mysqladmin")).toEqual({
    ...{ next: "8.0.41", minor: "8.4.3" },
  });
});

test("major versions come one after the other", () => {
  const all = ["31.0.1", "31.0.9", "32.0.0", "35.0.4", "30.0.6"];
  expect(newerTags("30.0.0", all)).toEqual({
    ...{ next: "30.0.6", major: "31.0.9", highest: "35.0.4" },
  });
  // One that doesn't exist isn't waited for.
  expect(newerTags("10.11.1", ["12.1.0", "13.0.0"])).toEqual({
    ...{ major: "12.1.0", highest: "13.0.0" },
  });
  expect(newerTags("34.0.0", all)).toEqual({ major: "35.0.4" });
  // What the data needs comes before a higher number.
  const bases = ["2.1.0-pg16", "3.0.0-pg16", "3.1.0-pg17"];
  expect(newerTags("2.0.0-pg16", bases)).toEqual({
    ...{ minor: "2.1.0-pg16", major: "3.0.0-pg16" },
  });
});

test("a program whose name only begins like another one is something else", () => {
  const all = ["2.15.2", "2.17.1"];
  for (const image of [
    ...["jc21/nginx-proxy-manager", "x/redis-commander", "x/mongo-express"],
    ...["x/mysql-backup", "x/php-ldap-admin", "x/python-app"],
    ...["x/postgres-exporter", "x/gitlab-runner", "x/my-nginx"],
  ]) {
    expect(newerTags("2.15.1", all, image)).toEqual({
      ...{ next: "2.15.2", minor: "2.17.1" },
    });
  }
  for (const image of [
    ...["nginx", "nginxinc/nginx-unprivileged", "redis/redis-stack-server"],
    ...["mongodb/mongodb-community-server", "getmeili/meilisearch"],
    ...["qdrant/qdrant", "clickhouse/clickhouse-server", "library/mysql"],
  ]) {
    expect(newerTags("2.15.1", all, image).major).toBe("2.17.1");
  }
});

test("a try stays within its version, also with words after it", () => {
  const all = ["0.40.24-rc3-rocm", "0.40.25-rc0-rocm", "0.40.24-rocm"];
  expect(newerTags("0.40.24-rc2-rocm", all)).toEqual({
    ...{ next: "0.40.24-rc3-rocm", unsure: "0.40.25-rc0-rocm" },
  });
});

test("the versions behind a tag have its words, and the most exact ones come first", () => {
  const all = [
    ...["35", "35.0", "35.0.4", "34.0.9", "36.0.0-rc1", "35.0.4-fpm"],
    ...["latest", "20261223", "sha-1a2b3c4", "release-5.3.1"],
  ];
  expect(versionsBehind("latest", all)).toEqual(["35.0.4", "34.0.9", "35.0"]);
  expect(versionsBehind("fpm", all)).toEqual(["35.0.4-fpm"]);
  expect(versionsBehind("stable-fpm", all)).toEqual(["35.0.4-fpm"]);
  expect(versionsBehind("34", all)).toEqual(["34.0.9"]);
  expect(versionsBehind("release", all)).toContain("release-5.3.1");
});

test("the second number of a language is a major version", () => {
  const all = ["8.3.20-fpm", "8.4.2-fpm"];
  for (const image of ["php", "team/php", "x/php-fpm"]) {
    expect(newerTags("8.3.1-fpm", all, image)).toEqual({
      ...{ next: "8.3.20-fpm", major: "8.4.2-fpm" },
    });
  }
  expect(newerTags("8.3.1-fpm", all, "team/phpmyadmin")).toEqual({
    ...{ next: "8.3.20-fpm", minor: "8.4.2-fpm" },
  });
});

test("the turn of a year is a small step", () => {
  const year = new Date().getFullYear();
  expect(newerTags(`${year}.12.1`, [`${year + 1}.1.0`])).toEqual({
    minor: `${year + 1}.1.0`,
  });
  expect(newerTags(`${year}.12`, [`${year + 1}.1`])).toEqual({
    minor: `${year + 1}.1`,
  });
  // Nobody has a version from the year after that.
  expect(newerTags(`${year}.12.1`, [`${year + 2}.1.0`])).toEqual({});
  // Without a month, the first number may be anything.
  expect(newerTags("2023.0.3", ["2024.0.1"])).toEqual({ major: "2024.0.1" });
  expect(newerTags("2024.3.1", ["2025.13.0"])).toEqual({ major: "2025.13.0" });
  expect(newerTags("2005.1.0", ["2006.1.0"])).toEqual({ major: "2006.1.0" });
});

test("a date is higher or lower than another one, and that is all", () => {
  expect(newerTags("240915", ["261223"])).toEqual({ minor: "261223" });
  expect(newerTags("2026-01-31", ["2027-01-01", "20280101"])).toEqual({
    minor: "2027-01-01",
  });
  expect(next("20261223.1", "20261223.2")).toBe("20261223.2");
  const minio = (time: string) => `RELEASE.${time}Z`;
  const now = minio("2025-04-22T22-12-26");
  const later = minio("2025-09-07T16-13-09");
  expect(newerTags(now, [minio("2025-04-03T14-56-28"), later])).toEqual({
    minor: later,
  });
});

test("the id of a commit says nothing about what came later", () => {
  for (const [now, other] of [
    ["git-e6b2915", "git-e6b9103"],
    ["9a0211a", "9a0672a"],
    ["sha-4d64c79a69d90069acc5200ae119c336f8d52bdc", "sha-5d64c79"],
    ["main-1234567", "main-2345678"],
  ]) {
    expect(newerTags(now!, [other!])).toEqual({});
  }
  // With a version next to it, that counts.
  expect(next("1.2.3-9a0211a", "1.2.4-1b2c3d4")).toBe("1.2.4-1b2c3d4");
  // Some have no letter.
  expect(next("1.2.3-9012114", "1.2.4-1b2c3d4")).toBe("1.2.4-1b2c3d4");
  expect(next("1.2.3-9a0211a", "1.2.4-1234567")).toBe("1.2.4-1234567");
  expect(newerTags("1.2.3-1234567", ["1.2.3-2345678"])).toEqual({});
});

test("a step to another first number is told apart", () => {
  expect(newerTags("v5.9.1", ["v5.9.2", "v6.0.0", "v7.1.0"])).toEqual({
    ...{ next: "v5.9.2", major: "v6.0.0", highest: "v7.1.0" },
  });
});

test("what an image is built on stays the same", () => {
  expect(newerTags("0.8.1-pg16", ["0.8.1-pg17"])).toEqual({});
  // The project has given the old one up.
  expect(newerTags("0.8.1-pg16", ["0.9.0-pg17"])).toEqual({
    major: "0.9.0-pg17",
  });
  expect(newerTags("18.4-alpine3.20", ["18.5-alpine3.21"])).toEqual({
    unsure: "18.5-alpine3.21",
  });
  expect(next("0.8.0-pg16", "0.8.1-pg16", "0.8.1-pg17")).toBe("0.8.1-pg16");
  expect(next("1.2.0-debian-12-r5", "1.2.0-debian-12-r6")).toBe(
    "1.2.0-debian-12-r6",
  );
  // Node.js 18 and 20, and not the number of a build.
  const nodes = ["4.1.0-18", "4.1.0-20", "4.0.8-20"];
  expect(newerTags("4.0.8-18", nodes)).toEqual({ minor: "4.1.0-18" });
  expect(newerTags("4.1.0-18", nodes)).toEqual({});
  expect(newerTags("4.1.0-18", ["4.2.0-20"])).toEqual({ unsure: "4.2.0-20" });
  expect(next("5.1.2-r1-ls99", "5.1.2-r2-ls100")).toBe("5.1.2-r2-ls100");
  // Here the version itself comes last.
  const all = ["pg16-v1.4.1", "pg16-v2.0.0", "pg17-v1.4.1"];
  expect(newerTags("pg16-v1.4.0", all)).toEqual({
    ...{ next: "pg16-v1.4.1", major: "pg16-v2.0.0" },
  });
});

test("a letter after the version is no try", () => {
  expect(newerTags("1.1.1a", ["1.1.1", "1.1.0", "1.1.1b"])).toEqual({});
  expect(newerTags("1.2b3", ["1.2b4", "1.2"])).toEqual({
    ...{ next: "1.2b4", unsure: "1.2" },
  });
});

test("who tries a version gets the next try, and decides about the version itself", () => {
  expect(next("v2.0.0-beta.1", "v2.0.0-beta.10", "v2.0.0-beta.2")).toBe(
    "v2.0.0-beta.10",
  );
  const out = ["v2.0.0-beta.2", "v2.0.0"];
  expect(newerTags("v2.0.0-beta.1", out)).toEqual({
    ...{ next: "v2.0.0-beta.2", unsure: "v2.0.0" },
  });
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

test("a number from another way to count never comes next, however high it is", () => {
  for (const [now, ...others] of [
    ["26.12.1", "26.12.20261215"],
    ["1.19.0", "1.120.20221218"],
    ["1.2.3", "1.2.99999", "1.2.20260101", `1.2.${"9".repeat(30)}`],
    ["26.12.20261215", "26.12.2"],
  ]) {
    expect(newerTags(now!, others)).toEqual({});
  }
  // The number of a build can grow a lot.
  expect(next("5.28.0.9999", "5.28.0.10274")).toBe("5.28.0.10274");
});

test("another processor is never the next version", () => {
  const all = [
    ...["1.3.5-arm32v7", "2.0.0-arm64v8", "1.3.6-amd64", "1.3.6-arm64"],
    ...["1.3.6-x86-64", "arm32v7-1.3.6", "1.3.6-armhf"],
  ];
  expect(newerTags("1.3.5-arm32v6", all)).toEqual({});
  expect(newerTags("1.3.5-arm32v6", ["1.3.6-arm32v6", ...all])).toEqual({
    next: "1.3.6-arm32v6",
  });
  expect(newerTags("arm32v7-1.3.5", all)).toEqual({ next: "arm32v7-1.3.6" });
});

test("a long list of odd tags doesn't keep a machine busy", () => {
  const odd = Array.from({ length: 50_000 }, (_, i) =>
    Array.from({ length: 60 }, (_, j) => (i + j) % 10).join("."),
  );
  const start = performance.now();
  expect(newerTags("1.2.3", odd)).toEqual({});
  expect(newerTags("1".repeat(128), odd)).toEqual({});
  expect(performance.now() - start).toBeLessThan(3000);
});

test("a tag that leads to one version after the other says how far", () => {
  const all = [
    "1.27.0",
    "1.27.1",
    "1.27",
    "1.28.0",
    "1.28",
    "12.3",
    "12.4",
    "12.4.1",
  ];
  expect(floats("latest", all)).toBe("all");
  expect(floats("php8.3-apache", all)).toBe("all");
  expect(floats("16-alpine", all)).toBe("minor");
  expect(floats("8", all, "mysql")).toBe("all");
  expect(floats("0", all)).toBe("all");
  expect(floats("1.27", all)).toBe("small");
  // Others such as 12.3 are versions of their own.
  expect(floats("12.4", all)).toBeUndefined();
  for (const whole of ["1.27.1", "20261223", "server-b4719"]) {
    expect(floats(whole, all)).toBeUndefined();
  }
});

test("the tags for everybody have the same words", () => {
  expect(currentTags("3.1.4-alpine")).toEqual([
    ...["latest", "latest-alpine", "stable", "stable-alpine"],
    ...["release", "release-alpine", "alpine", "3-alpine"],
  ]);
  expect(currentTags("pr-plugins-3.1.2.4913")).toContain("pr-plugins");
  expect(currentTags("arm64v8-4.0.20")).toContain("arm64v8-latest");
  expect(currentTags("v0.5.4")).not.toContain("v0");
});
