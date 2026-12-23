import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeRegistry } from "../../core/fake-registry.ts";
import { NewerImages, type NewerImagesOptions } from "./newer-images.ts";

const hour = 3_600_000;
const wiki = "ghcr.io/team/wiki";

let folder: string;
let registry: FakeRegistry;
let now: number;
let images: NewerImages;
const start = (more: Partial<NewerImagesOptions> = {}) =>
  new NewerImages({
    ...{ folder, registry: registry.options, now: () => now },
    signIns: async () => new Map(),
    ...more,
  });
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "newer-"));
  registry = new FakeRegistry();
  now = Date.parse("2026-12-01T00:00:00Z");
  images = start();
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

test("the digest follows the version, where Git has one", async () => {
  const old = registry.publish(`${wiki}:v1.0.0`);
  const digest = registry.publish(`${wiki}:v1.1.0`, {
    source: "https://github.com/team/wiki",
  });
  const major = registry.publish(`${wiki}:v2.0.0`);
  const [plain, exact] = [`${wiki}:v1.0.0`, `${wiki}:v1.0.0@${old}`];
  await images.look([plain, exact]);
  const source = "https://github.com/team/wiki";
  expect(images.of(plain)).toEqual([
    { image: plain, to: `${wiki}:v1.1.0`, source },
    { image: plain, to: `${wiki}:v2.0.0`, isMajor: true },
  ]);
  expect(images.of(exact)).toEqual([
    { image: exact, to: `${wiki}:v1.1.0@${digest}`, source },
    { image: exact, to: `${wiki}:v2.0.0@${major}`, isMajor: true },
  ]);
});

test("a version that was built again counts where Git has the digest", async () => {
  const old = registry.publish(`${wiki}:version-1.0`);
  const image = `${wiki}:version-1.0@${old}`;
  await images.look([image]);
  expect(images.of(image)).toEqual([]);
  const digest = registry.publish(`${wiki}:version-1.0`);
  await images.look([image, `${wiki}:version-1.0`], { again: true });
  expect(images.of(image)).toEqual([
    { image, to: `${wiki}:version-1.0@${digest}` },
  ]);
  expect(images.of(`${wiki}:version-1.0`)).toEqual([]);
});

test("a tag that only moves on is followed by its digest, without reading all versions", async () => {
  const old = registry.publish(`${wiki}:stable`);
  const image = `${wiki}:stable@${old}`;
  const digest = registry.publish(`${wiki}:stable`);
  registry.publish(`${wiki}:1.0.0`);
  await images.look([image]);
  expect(images.of(image)).toEqual([{ image, to: `${wiki}:stable@${digest}` }]);
  expect(
    registry.requests.some(({ what }) => what.includes("tags")),
  ).toBeFalse();
});

test("a version without an image for this machine waits", async () => {
  registry.publish(`${wiki}:1.0`);
  registry.publish(`${wiki}:1.1`, { architectures: ["riscv64"] });
  await images.look([`${wiki}:1.0`]);
  expect(images.of(`${wiki}:1.0`)).toEqual([]);
  // Somebody who builds at home often has only one kind.
  registry.publish(`${wiki}:1.1`, { only: "riscv64" });
  await images.look([`${wiki}:1.0`], { again: true });
  expect(images.of(`${wiki}:1.0`)).toEqual([]);
  registry.publish(`${wiki}:1.1`, {
    only: process.arch === "arm64" ? "arm64" : "amd64",
  });
  await images.look([`${wiki}:1.0`], { again: true });
  expect(images.of(`${wiki}:1.0`)).toMatchObject([{ to: `${wiki}:1.1` }]);
});

test("nobody asks again for some hours, also after a restart", async () => {
  registry.publish(`${wiki}:1.0`);
  registry.publish(`${wiki}:1.1`);
  await images.look([`${wiki}:1.0`]);
  registry.requests.length = 0;
  const next = start();
  expect(next.of(`${wiki}:1.0`)).toHaveLength(1);
  now += 5 * hour;
  await next.look([`${wiki}:1.0`]);
  expect(registry.requests).toEqual([]);
  now += 2 * hour;
  await next.look([`${wiki}:1.0`]);
  // What an unchanged version is made of is known already.
  const asked = registry.requests.map(({ what }) => what.split(" ")[0]);
  expect(asked).toEqual(["GET", "GET", "GET", "HEAD"]);
  expect(next.of(`${wiki}:1.0`)).toHaveLength(1);
});

test("a file that nobody can read costs one look, and images that are gone are forgotten", async () => {
  registry.publish(`${wiki}:1.0`);
  await images.look([`${wiki}:1.0`]);
  const file = join(folder, "newer-images.json");
  writeFileSync(file, "{");
  registry.publish("news:1.0");
  registry.publish("news:1.1");
  const next = start();
  await next.look(["news:1.0"]);
  expect(next.of("news:1.0")).toMatchObject([{ to: "news:1.1" }]);
  expect(readFileSync(file, "utf8")).not.toContain("wiki");
});

test("one registry that is down doesn't keep the others from answering", async () => {
  for (const name of ["news", wiki]) {
    registry.publish(`${name}:1.0`);
    registry.publish(`${name}:1.1`);
  }
  const all = ["news:1.0", `${wiki}:1.0`];
  await images.look(all);
  registry.down.add("ghcr.io");
  registry.publish("news:1.2");
  now += 7 * hour;
  await images.look(all);
  expect(images.of("news:1.0")).toMatchObject([{ to: "news:1.2" }]);
  // What was known is still there, and nobody needs to hear of an hour without an answer.
  expect(images.of(`${wiki}:1.0`)).toMatchObject([{ to: `${wiki}:1.1` }]);
  expect(images.problemOf(`${wiki}:1.0`)).toBeUndefined();
  now += 25 * hour;
  await images.look(all);
  expect(images.problemOf(`${wiki}:1.0`)).toBe("ghcr.io doesn't answer.");
  registry.down.clear();
  now += hour;
  await images.look(all);
  expect(images.problemOf(`${wiki}:1.0`)).toBeUndefined();
});

test("a registry that wants fewer requests gets none until its time is over", async () => {
  const all = ["news:1.0", "wiki:1.0"];
  for (const one of all) registry.publish(one);
  registry.busy.set("registry-1.docker.io", "7200");
  await images.look(all);
  expect(registry.requests).toHaveLength(1);
  now += 1.5 * hour;
  const { problems } = await images.look(all, { again: true });
  expect(problems).toEqual(Array(2).fill("docker.io wants fewer requests."));
  expect(registry.requests).toHaveLength(1);
  registry.busy.clear();
  now += hour;
  await images.look(all);
  const lists = registry.requests.filter(({ what }) => /tags/.test(what));
  // Each list is asked for twice, because the first answer only says where to get a token.
  expect(lists.length).toBe(5);
  expect(images.problemOf("news:1.0")).toBeUndefined();
});

test("a private image is found with the sign-in of the machine, and its problem names no secret", async () => {
  registry.signIns.set("ghcr.io", "sam:secret");
  registry.publish(`${wiki}:1.0`);
  registry.publish(`${wiki}:1.1`);
  await images.look([`${wiki}:1.0`]);
  now += 25 * hour;
  await images.look([`${wiki}:1.0`]);
  expect(images.problemOf(`${wiki}:1.0`)).toBe(
    `The registry doesn't have ${wiki}, or it's private.`,
  );
  const signIns = async () => new Map([["ghcr.io", btoa("sam:secret")]]);
  const signedIn = start({ signIns });
  await signedIn.look([`${wiki}:1.0`], { again: true });
  expect(signedIn.of(`${wiki}:1.0`)).toMatchObject([{ to: `${wiki}:1.1` }]);
  const text = readFileSync(join(folder, "newer-images.json"), "utf8");
  expect(text).not.toContain(btoa("sam:secret"));
  expect(text).not.toContain("for-ghcr.io");
});

test("images that were built here, or whose version is a variable, aren't asked for", async () => {
  await images.look([
    "local/notes:v1.0.0",
    "wiki:${VERSION}",
    `wiki@sha256:${"a".repeat(64)}`,
  ]);
  expect(registry.requests).toEqual([]);
});

test("a tag that only moves on doesn't hide the versions of the same image", async () => {
  const digest = registry.publish(`${wiki}:stable`);
  registry.publish(`${wiki}:1.0`);
  registry.publish(`${wiki}:1.1`);
  await images.look([`${wiki}:stable@${digest}`, `${wiki}:1.0`]);
  expect(images.of(`${wiki}:1.0`)).toMatchObject([{ to: `${wiki}:1.1` }]);
});

test("an image that has nothing new costs no download", async () => {
  const digest = registry.publish(`${wiki}:1.0`);
  await images.look([`${wiki}:1.0@${digest}`]);
  const asked = registry.requests.map(({ what }) => what);
  expect(asked.filter((what) => /^GET .*(manifests|blobs)/.test(what))).toEqual(
    [],
  );
});

test("a version that can't be read doesn't hide the others", async () => {
  const digest = registry.publish(`${wiki}:1.0`);
  const image = `${wiki}:1.0@${digest}`;
  registry.publish(`${wiki}:1.1`);
  const major = registry.publish(`${wiki}:2.0`);
  registry.contents.delete(major);
  const { problems } = await images.look([image]);
  expect(problems).toHaveLength(1);
  expect(images.of(image)).toMatchObject([
    { to: expect.stringContaining(":1.1@") },
  ]);
  // An hour later, all of it is there.
  registry.publish(`${wiki}:2.0`);
  now += hour;
  expect(await images.look([image])).toEqual({ hasNews: true, problems: [] });
  expect(images.of(image)).toHaveLength(2);
});

test("a version that its project has deleted still gets a newer one", async () => {
  registry.publish(`${wiki}:2.0`);
  const image = `${wiki}:1.0@sha256:${"a".repeat(64)}`;
  const { problems } = await images.look([image]);
  expect(problems).toEqual([]);
  expect(images.of(image)).toMatchObject([{ isMajor: true }]);
});

test("an odd address on an image is written in the usual way or left out", async () => {
  const sourceOf = async (source: string) => {
    registry.publish(`${wiki}:1.1`, { source });
    await images.look([`${wiki}:1.0`], { again: true });
    return images.of(`${wiki}:1.0`)[0]!.source;
  };
  registry.publish(`${wiki}:1.0`);
  expect(await sourceOf(" https:github.com/team/wiki")).toBe(
    "https://github.com/team/wiki",
  );
  expect(await sourceOf("javascript:alert(1)")).toBeUndefined();
  expect(await sourceOf("team/wiki")).toBeUndefined();
});
