import { expect, test } from "bun:test";
import type { Release } from "./api.ts";
import { describeReleases, repoOf } from "./notes.ts";

const release = (
  tag_name: string,
  body = `What is new in ${tag_name}`,
  more: Partial<Release> = {},
): Release => ({
  ...{ tag_name, body, name: null, draft: false, prerelease: false },
  html_url: `https://github.com/team/app/releases/tag/${tag_name}`,
  ...more,
});
const titles = (releases: Release[], from: string, to: string) =>
  describeReleases(releases, from, to)
    .notes?.split("\n\n")
    .filter((_, i) => i % 2 === 0);

test("every release after the old version counts, the newest first", () => {
  const all = ["v2.0.0", "v1.12.0", "v1.11.0", "v1.10.0", "v1.9.0"];
  const releases = all.map((name) => release(name));
  expect(titles(releases, "1.10.0", "1.12.0")).toEqual(["v1.12.0", "v1.11.0"]);
  // A fix for an older version can come later than a newer one.
  expect(titles(releases.toReversed(), "1.10", "2.0")).toEqual([
    ...["v2.0.0", "v1.12.0", "v1.11.0"],
  ]);
  expect(describeReleases(releases, "1.10.0", "1.12.0").url).toEndWith(
    "/v1.12.0",
  );
});

test("an image that was released again brings its newest notes", () => {
  const releases = ["1.4.2.10-ls12", "1.4.2.10-ls11", "1.4.1.9-ls10"].map(
    (name) => release(name),
  );
  expect(titles(releases, "version-1.4.1.9", "version-1.4.2.10")).toEqual([
    "1.4.2.10-ls12",
  ]);
  expect(titles(releases, "version-1.4.2.10", "version-1.4.2.10")).toEqual([
    "1.4.2.10-ls12",
  ]);
});

test("a version with one number only counts under its whole name", () => {
  const releases = ["RELEASE.2026-05-01", "RELEASE.2026-04-22", "3.21.0"].map(
    (name) => release(name),
  );
  expect(titles(releases, "RELEASE.2026-04-01", "RELEASE.2026-04-22")).toEqual([
    "RELEASE.2026-04-22",
  ]);
  expect(titles(releases, "22-alpine3.20", "22-alpine3.21")).toBeUndefined();
  expect(titles([release("v18")], "17", "18")).toEqual(["v18"]);
});

test("drafts and tries stay out, unless one is the version itself", () => {
  const releases = [
    release("v1.3.0", undefined, { draft: true }),
    release("v1.2.0-rc1", undefined, { prerelease: true }),
    release("v1.1.0"),
  ];
  expect(titles(releases, "1.0.0", "1.3.0")).toEqual(["v1.1.0"]);
  expect(titles(releases, "1.0.0", "1.2.0-rc1")).toEqual([
    ...["v1.2.0-rc1", "v1.1.0"],
  ]);
});

test("nothing is claimed about versions that aren't there", () => {
  expect(describeReleases([], "1.0", "1.1")).toEqual({});
  expect(describeReleases([release("nightly")], "1.0", "1.1")).toEqual({});
  expect(describeReleases([release("v1.1")], "latest", "latest")).toEqual({});
  const empty = release("v1.1", "");
  expect(describeReleases([empty], "1.0", "1.1").notes).toBeUndefined();
  const elsewhere = release("v1.1", "x", { html_url: "javascript:alert(1)" });
  expect(describeReleases([elsewhere], "1.0", "1.1").url).toBeUndefined();
});

test("the notes become plain text", () => {
  const body = `#### Changes

* Fix <b>subtitles</b> &amp; seeking [#15001](https://github.com/x/y/issues/1)
- **Faster** start<br>on slow disks ![chart](https://example.com/chart.png)
<!-- for editors -->


Thanks to everyone`.replaceAll("\n", "\r\n");
  const { notes } = describeReleases([release("v1.1", body)], "1.0", "1.1");
  expect(notes).toBe(`v1.1

Changes

- Fix subtitles & seeking #15001
- Faster start
on slow disks

Thanks to everyone`);
  const long = release("v1.1", "x".repeat(200_000));
  const text = describeReleases([long], "1.0", "1.1").notes!;
  expect(text.length).toBeLessThanOrEqual(50_000);
});

test("a repo is found in any address in it", () => {
  expect(repoOf("https://github.com/team/app")).toBe("team/app");
  expect(repoOf("https://github.com/team/app.git")).toBe("team/app");
  expect(repoOf("https://github.com/team/app/tree/main/docker")).toBe(
    "team/app",
  );
  expect(repoOf("https://github.com/team")).toBeUndefined();
  expect(repoOf("https://github.com.example.org/a/b")).toBeUndefined();
  expect(repoOf("not a page")).toBeUndefined();
});
