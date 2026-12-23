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
    local: async () => undefined,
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
  const digest = registry.publish(`${wiki}:v1.0.1`);
  const major = registry.publish(`${wiki}:v2.0.0`);
  const [plain, exact] = [`${wiki}:v1.0.0`, `${wiki}:v1.0.0@${old}`];
  await images.look([plain, exact]);
  expect(images.of(plain)).toEqual([
    { image: plain, to: `${wiki}:v1.0.1` },
    { image: plain, to: `${wiki}:v2.0.0`, step: "major" },
  ]);
  expect(images.of(exact)).toEqual([
    { image: exact, to: `${wiki}:v1.0.1@${digest}` },
    { image: exact, to: `${wiki}:v2.0.0@${major}`, step: "major" },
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

test("a version without an image for this machine waits", async () => {
  registry.publish(`${wiki}:1.0.0`);
  registry.publish(`${wiki}:1.0.1`, { architectures: ["riscv64"] });
  await images.look([`${wiki}:1.0.0`]);
  expect(images.of(`${wiki}:1.0.0`)).toEqual([]);
  // Somebody who builds at home often has only one kind.
  registry.publish(`${wiki}:1.0.1`, { only: "riscv64" });
  await images.look([`${wiki}:1.0.0`], { again: true });
  expect(images.of(`${wiki}:1.0.0`)).toEqual([]);
  registry.publish(`${wiki}:1.0.1`, {
    only: process.arch === "arm64" ? "arm64" : "amd64",
  });
  await images.look([`${wiki}:1.0.0`], { again: true });
  expect(images.of(`${wiki}:1.0.0`)).toMatchObject([{ to: `${wiki}:1.0.1` }]);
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
  registry.contents.delete(registry.publish(`${wiki}:1.1`));
  registry.publish(`${wiki}:2.0`);
  const { problems } = await images.look([image]);
  expect(problems).toHaveLength(1);
  expect(images.of(image)).toMatchObject([{ step: "major" }]);
  // An hour later, all of it is there.
  registry.publish(`${wiki}:1.1`);
  now += hour;
  expect(await images.look([image])).toEqual({ hasNews: true, problems: [] });
  expect(images.of(image)).toHaveLength(2);
});

test("a version that its project has deleted still gets a newer one", async () => {
  registry.publish(`${wiki}:2.0`);
  const image = `${wiki}:1.0@sha256:${"a".repeat(64)}`;
  const { problems } = await images.look([image]);
  expect(problems).toEqual([]);
  expect(images.of(image)).toMatchObject([{ step: "major" }]);
});

test("an odd address on an image is written in the usual way or left out", async () => {
  registry.publish(`${wiki}:1.0`);
  registry.publish(`${wiki}:1.1`);
  const pageOf = async (source: string | undefined) => {
    rmSync(join(folder, "newer-images.json"), { force: true });
    const own = start({ local: async () => ({ source }) });
    await own.look([`${wiki}:1.0`]);
    return own.of(`${wiki}:1.0`)[0]!.source;
  };
  expect(await pageOf(" https:github.com/team/wiki")).toBe(
    "https://github.com/team/wiki",
  );
  expect(await pageOf("javascript:alert(1)")).toBeUndefined();
  expect(await pageOf("team/wiki")).toBeUndefined();
  expect(await pageOf(undefined)).toBeUndefined();
});

const downloads = () =>
  registry.requests.filter(({ what }) => /^GET .*\/manifests\//.test(what))
    .length;

/** What the machine knows without asking anybody. */
const local = async () => ({ created: "2026-01-01T00:00:00Z" });

test("most downloads of a registry stay for the apps", async () => {
  images = start({ local });
  const all = Array.from({ length: 40 }, (_, i) => `app${i}:1.0.0`);
  for (const image of all) {
    for (const tag of ["1.0.0", "1.0.1", "2.0.0"]) {
      registry.publish(image.replace("1.0.0", tag));
    }
  }
  const small = () =>
    all.filter((image) => images.of(image).some(({ step }) => !step)).length;
  const { problems } = await images.look(all, { again: true });
  // One for the list of processors, and one for the image of this one.
  expect(downloads()).toBe(30);
  expect(small()).toBe(15);
  // A person looks at those first, so nobody needs to know more.
  expect(
    all.every((image) => images.of(image).at(-1)?.step === "major"),
  ).toBeTrue();
  expect(problems).toHaveLength(25);
  expect(problems[0]).toStartWith("Many apps have new versions, and docker.io");

  // The next process counts on, also when this one ends in the middle.
  now += 2 * hour;
  images = start({ local });
  await images.look(all);
  expect(downloads()).toBe(30);
  for (const count of [60, 80]) {
    now += 6 * hour;
    await images.look(all);
    expect(downloads()).toBe(count);
  }
  expect(small()).toBe(40);
  // Nothing new costs nothing, however often somebody asks.
  await images.look(all, { again: true });
  expect(downloads()).toBe(80);
});

test("each image has its turn, also when all of them are built again all the time", async () => {
  images = start({ local });
  const digests = new Map<string, string>();
  const all = Array.from({ length: 40 }, (_, i) => {
    const digest = registry.publish(`app${i}:1.0.0`);
    return `app${i}:1.0.0@${digest}`;
  });
  const seen = new Set<string>();
  for (let day = 0; day < 4; day++) {
    for (let look = 0; look < 4; look++) {
      for (let i = 0; i < 40; i++) registry.publish(`app${i}:1.0.0`);
      // Each hour in between, those that had no turn are tried again.
      for (let i = 0; i < 6; i++) {
        now += hour;
        await images.look(all);
      }
      for (const image of all) {
        const [found] = images.of(image);
        if (found && digests.get(image) !== found.to) seen.add(image);
        if (found) digests.set(image, found.to);
      }
    }
  }
  expect(seen.size).toBe(40);
});

test("one app with many images leaves something for the others", async () => {
  images = start({ local });
  const all = Array.from({ length: 12 }, (_, i) => `app${i}:1.0.0`);
  for (const image of all) {
    registry.publish(image);
    registry.publish(image.replace("1.0.0", "1.0.1"));
  }
  const appOf = (image: string) => (image === "app11:1.0.0" ? "small" : "big");
  await images.look(all, { appOf });
  expect(downloads()).toBe(12);
  expect(images.of("app11:1.0.0")).toHaveLength(1);
});

test("a process that ends in the middle has spent its downloads", async () => {
  registry.publish("a:1.0.0");
  registry.publish("a:1.0.1");
  let saved = "";
  const fetch: typeof registry.options.fetch = async (url, init) => {
    if (url.includes("/blobs/")) {
      saved = readFileSync(join(folder, "newer-images.json"), "utf8");
    }
    return registry.answer(url, init);
  };
  images = start({ local, registry: { ...registry.options, fetch } });
  await images.look(["a:1.0.0"]);
  expect(JSON.parse(saved).downloads).toHaveLength(2);
});

test("all names of Docker Hub share one count", async () => {
  images = start({ local });
  const names = ["a/x", "docker.io/b/x", "index.docker.io/c/x"];
  const all = [...names, "registry-1.docker.io/d/x"];
  for (const name of all) {
    registry.publish(`${name}:1.0.0`);
    registry.publish(`${name}:1.0.1`);
  }
  await images.look(all.map((name) => `${name}:1.0.0`));
  const { downloads: spent } = JSON.parse(
    readFileSync(join(folder, "newer-images.json"), "utf8"),
  );
  expect(new Set(spent.map(({ host }: { host: string }) => host))).toEqual(
    new Set(["docker.io"]),
  );
  expect(spent).toHaveLength(8);
});

test("a clock that was wrong doesn't make a registry wait for long", async () => {
  registry.publish("a:1.0.0");
  registry.publish("a:1.0.1");
  registry.busy.set("registry-1.docker.io", "7200");
  now += 30 * 24 * hour;
  await images.look(["a:1.0.0"]);
  registry.busy.clear();
  now -= 30 * 24 * hour;
  await images.look(["a:1.0.0"]);
  expect(images.of("a:1.0.0")).toHaveLength(1);
});

test("a version for other machines is only looked at once", async () => {
  images = start({ local });
  registry.publish(`${wiki}:1.0.0`);
  registry.publish(`${wiki}:1.0.1`, { architectures: ["riscv64"] });
  await images.look([`${wiki}:1.0.0`]);
  await images.look([`${wiki}:1.0.0`], { again: true });
  expect(downloads()).toBe(1);
});

test("a name that no registry can have costs only its own app", async () => {
  registry.publish(`${wiki}:1.0`);
  registry.publish(`${wiki}:1.1`);
  const bad = ["ghcr.io:x/foo:1.0.0", "ghcr.io:99999/a:1.0"];
  const { problems } = await images.look([...bad, `${wiki}:1.0`]);
  expect(problems).toHaveLength(2);
  expect(problems[0]).toContain("isn't the name of an image.");
  expect(images.of(`${wiki}:1.0`)).toHaveLength(1);
});

test("only the next major version is offered, and the highest one is named", async () => {
  for (const tag of ["30.0.0", "31.0.9", "35.0.4"]) {
    registry.publish(`${wiki}:${tag}`);
  }
  const image = `${wiki}:30.0.0`;
  await images.look([image]);
  expect(images.of(image)).toEqual([
    { image, to: `${wiki}:31.0.9`, step: "major", highest: "35.0.4" },
  ]);
  // A look that fails doesn't make it forget that.
  registry.down.add("ghcr.io");
  await images.look([image], { again: true });
  expect(images.of(image)).toMatchObject([{ highest: "35.0.4" }]);
});

test("a version that is unclear is told apart", async () => {
  for (const tag of ["12.3", "12.4", "12.4.1"])
    registry.publish(`${wiki}:${tag}`);
  await images.look([`${wiki}:12.4`]);
  expect(images.of(`${wiki}:12.4`)).toEqual([
    { image: `${wiki}:12.4`, to: `${wiki}:12.4.1`, step: "unsure" },
  ]);
});
