import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeRegistry } from "../../core/fake-registry.ts";
import { NewerImages } from "./newer-images.ts";
import type { NewerImage } from "./types.ts";
import { readFacts, reasons } from "./version-proof.ts";

type Tag = {
  /** Without it, the image doesn't say. */
  made?: string;
  also?: string[];
  labels?: Record<string, string>;
};
type Answer = Pick<NewerImage, "step" | "why" | "names"> & { to: string };

let folder: string;
beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), "proof-"));
});
afterEach(() => rmSync(folder, { recursive: true, force: true }));

/** What a machine finds for the first of the tags. */
async function look(
  name: string,
  tags: Record<string, Tag>,
  { withDigest = false, next }: { withDigest?: boolean; next?: Tag } = {},
): Promise<Answer[]> {
  // Each one with all its downloads.
  rmSync(join(folder, "newer-images.json"), { force: true });
  const registry = new FakeRegistry();
  const publish = (tag: string, { made, ...more }: Tag) =>
    registry.publish(`${name}:${tag}`, { created: made ?? "", ...more });
  const digests = Object.entries(tags).map(([tag, one]) => publish(tag, one));
  const [now = ""] = Object.keys(tags);
  if (next) publish(now, next);
  const image = `${name}:${now}${withDigest ? `@${digests[0]}` : ""}`;
  const images = new NewerImages({
    ...{ folder, registry: registry.options },
    signIns: async () => new Map(),
    local: async () => undefined,
  });
  const { problems } = await images.look([image], { again: true });
  expect(problems).toEqual([]);
  return images.of(image).map(({ to, step, why, names }) => ({
    to: to.slice(name.length + 1).replace(/@.*/, ""),
    ...(step && { step }),
    ...(why && { why }),
    ...(names && { names }),
  }));
}
const unsure = (to: string, why?: string): Answer => ({
  ...{ to, step: "unsure" },
  ...(why && { why }),
});

test("a small step only needs an image that isn't older", async () => {
  const now = { made: "2026-05-01" };
  expect(
    await look("x", { "1.2.3": now, "1.2.4": { made: "2026-06-01" } }),
  ).toEqual([{ to: "1.2.4" }]);
  expect(
    await look("x", { "1.2.3": now, "1.2.4": { made: "2026-04-01" } }),
  ).toEqual([unsure("1.2.4", reasons.older)]);
  // However long that is, because it's the same version.
  const late = { "1.2.3": now, "1.2.4": { made: "2026-12-01" } };
  expect(await look("x", late)).toEqual([{ to: "1.2.4" }]);
});

test("without a date, only three plain numbers say enough", async () => {
  for (const made of [undefined, "1970-01-01T00:00:00Z", "1980-01-01", "?"]) {
    expect(await look("x", { "v1.2.3": {}, "v1.2.4": { made } })).toEqual([
      { to: "v1.2.4" },
    ]);
    expect(
      await look("x", { "1.2.3-alpine": {}, "1.2.4-alpine": { made } }),
    ).toEqual([unsure("1.2.4-alpine", reasons.noDate)]);
    expect(await look("x", { "1.2.3.4": {}, "1.2.3.5": { made } })).toEqual([
      unsure("1.2.3.5", reasons.noDate),
    ]);
  }
  // A program that writes the same date each time.
  const made = "2024-01-01";
  expect(await look("x", { "1.2.3.4": { made }, "1.2.3.5": { made } })).toEqual(
    [unsure("1.2.3.5", reasons.noDate)],
  );
});

test("another second number needs the word of the project", async () => {
  const now = { made: "2026-05-01" };
  const next = { made: "2026-07-01" };
  expect(await look("x", { "1.2.3": now, "1.3.0": next })).toEqual([
    unsure("1.3.0", reasons.notCurrent),
  ]);
  for (const [tag, to, also] of [
    ["1.2.3", "1.3.0", "latest"],
    ["1.2.3", "1.3.0", "stable"],
    ["1.2.3", "1.3.0", "1"],
    ["v1.2.3", "v1.3.0", "v1"],
    ["1.2.3-alpine", "1.3.0-alpine", "latest-alpine"],
    ["1.2.3-alpine", "1.3.0-alpine", "alpine"],
    ["1.2.3-management", "1.3.0-management", "1-management"],
    ["release-1.2.3", "release-1.3.0", "release"],
    ["2026.11.0", "2026.12.0", "latest"],
    ["2025.12.0", "2026.1.0", "latest"],
    ["260501", "260701", "latest"],
  ] as const) {
    const tags = { [tag]: now, [to]: { ...next, also: [also] } };
    expect({ also, found: await look("x", tags) }).toEqual({
      ...{ also, found: [{ to }] },
    });
  }
  // The word is about another one.
  const beta = {
    "4.10.3.0": { ...now, also: ["latest"] },
    "4.11.0.27": { ...next, also: ["beta"] },
  };
  expect(await look("x", beta)).toEqual([
    unsure("4.11.0.27", reasons.notCurrent),
  ]);
});

test("of several versions of one day, the one that the project means comes next", async () => {
  const made = "2026-07-01";
  const tags = {
    "2026.6.20-aaaaaa1": { made: "2026-06-20" },
    "2026.7.1-bbbbbb1": { made },
    "2026.7.1-ccccc11": { made, also: ["latest"] },
    "2026.7.1-1234567": { made },
  };
  expect(await look("x", tags)).toEqual([{ to: "2026.7.1-ccccc11" }]);
});

test("a person looks first when much time has passed, or when nobody knows how much", async () => {
  const to = (made?: string) => ({
    ...{ "1.2.3": { made: "2025-10-01" } },
    "1.3.0": { made, also: ["latest"] },
  });
  expect(await look("x", to("2026-03-25"))).toEqual([{ to: "1.3.0" }]);
  expect(await look("x", to("2026-06-01"))).toEqual([
    unsure("1.3.0", "Released 8 months after yours."),
  ]);
  const old = { "1.2.3": { made: "2023-06-01" } };
  expect(await look("x", { ...to("2026-06-01"), ...old })).toEqual([
    unsure("1.3.0", "Released 3 years after yours."),
  ]);
  expect(await look("x", to("2025-09-01"))).toEqual([
    unsure("1.3.0", reasons.older),
  ]);
  expect(await look("x", to())).toEqual([unsure("1.3.0", reasons.noDate)]);
});

test("a smaller step goes on while a larger one waits", async () => {
  expect(
    await look("x", {
      "1.2.3": { made: "2025-01-01" },
      "1.2.9": { made: "2026-05-01" },
      "1.8.0": { made: "2026-06-01", also: ["latest"] },
    }),
  ).toEqual([
    { to: "1.2.9" },
    unsure("1.8.0", "Released 17 months after yours."),
  ]);
});

test("nothing before 1.0 and nothing of GitLab goes further by itself", async () => {
  const [made, later] = ["2026-05-01", "2026-06-01"];
  const early = {
    ...{ "0.26.2": { made }, "0.26.3": { made: later } },
    "0.27.0": { made: later, also: ["latest"] },
  };
  expect(await look("x", early)).toEqual([
    { to: "0.26.3" },
    unsure("0.27.0", reasons.early),
  ]);
  const gitlab = {
    "17.8.1-ce.0": { made },
    "17.8.2-ce.0": { made: later, also: ["latest"] },
  };
  expect(await look("gitlab/gitlab-ce", gitlab)).toEqual([
    unsure("17.8.2-ce.0", reasons.eachStep),
  ]);
  expect(
    await look(
      "gitlab/gitlab-ce",
      { "17.8.1-ce.0": { made } },
      {
        ...{ withDigest: true, next: { made: later } },
      },
    ),
  ).toEqual([unsure("17.8.1-ce.0", reasons.eachStep)]);
});

const version = (name: string) => ({
  "org.opencontainers.image.version": name,
});

test("a tag such as latest goes as far as the versions of its images", async () => {
  const [made, later] = ["2026-05-01", "2026-06-01"];
  const moved = async (
    [from, to]: [string, string],
    { tag = "latest", name = "x", labels = false, suffix = "" } = {},
  ) => {
    const [answer] = await look(
      name,
      {
        [tag]: {
          ...{ made, also: [`${from}${suffix}`] },
          ...(labels && { labels: version(from) }),
        },
      },
      {
        withDigest: true,
        next: { made: later, also: [`${to}${suffix}`] },
      },
    );
    return answer;
  };
  /** The one of now is known by its label, and the new one by its tag. */
  const known = { labels: true };
  const step = (from: string, to: string, more = {}) => ({
    ...{ to: "latest", names: { from, to }, ...more },
  });
  expect(await moved(["1.2.3", "1.2.4"], known)).toEqual(
    step("1.2.3", "1.2.4"),
  );
  expect(await moved(["1.2.3", "1.3.0"], known)).toEqual(
    step("1.2.3", "1.3.0"),
  );
  // From Nextcloud 34 to 35, nobody may go unasked.
  expect(await moved(["34.0.2", "35.0.1"], known)).toEqual(
    step("34.0.2", "35.0.1", { step: "major" }),
  );
  expect(await moved(["8.0.1", "8.4.0"], { ...known, name: "mysql" })).toEqual(
    step("8.0.1", "8.4.0", { step: "major" }),
  );
  expect(await moved(["0.4.1", "0.5.0"], known)).toEqual(
    step("0.4.1", "0.5.0", { step: "unsure", why: reasons.early }),
  );
  expect(await moved(["1.2.4", "1.2.3"], known)).toEqual(
    step("1.2.4", "1.2.3", { step: "unsure" }),
  );
  // Nobody knows what the one of now was.
  expect(await moved(["1.2.3", "1.2.4"])).toEqual(
    unsure("latest", reasons.noVersion),
  );
  const alpine = { ...known, tag: "stable-alpine", suffix: "-alpine" };
  expect(await moved(["1.2.3", "1.3.0"], alpine)).toEqual({
    to: "stable-alpine",
    names: { from: "1.2.3-alpine", to: "1.3.0-alpine" },
  });
  // A branch, about which the project says nothing.
  expect(await moved(["1.2.3", "1.3.0"], { ...known, tag: "main" })).toEqual({
    ...{ to: "main", names: { from: "1.2.3", to: "1.3.0" } },
    ...{ step: "unsure", why: reasons.notCurrent },
  });
});

test("a label that comes from another image doesn't count", async () => {
  const [now, next] = [
    { made: "2026-05-01", labels: version("24.04") },
    { made: "2026-06-01", labels: version("24.10") },
  ];
  const answer = [unsure("latest", reasons.noVersion)];
  const options = { withDigest: true, next };
  // No tag has these versions of Ubuntu, or it leads to another image.
  expect(await look("x", { latest: now }, options)).toEqual(answer);
  const others = { "24.04": {}, "24.10": {} };
  expect(await look("x", { latest: now, ...others }, options)).toEqual(answer);
  const odd = version("1.0\nprivileged: true");
  expect(readFacts({ labels: odd }, "x")).toEqual({});
});

test("the version behind a tag is remembered while it's still the same", async () => {
  const registry = new FakeRegistry();
  const digest = registry.publish("x:latest", { also: ["34.0.2"] });
  const image = `x:latest@${digest}`;
  const images = new NewerImages({
    ...{ folder, registry: registry.options, everyMs: 0 },
    signIns: async () => new Map(),
    local: async () => undefined,
  });
  await images.look([image]);
  expect(images.of(image)).toEqual([]);
  expect(registry.requests.some(({ what }) => /blobs/.test(what))).toBeFalse();
  registry.publish("x:latest", { also: ["34.0.3"] });
  await images.look([image]);
  expect(images.of(image)).toMatchObject([
    { names: { from: "34.0.2", to: "34.0.3" } },
  ]);
  expect(images.of(image)[0]!.step).toBeUndefined();
});

test("long names of versions are still known after a restart", async () => {
  const registry = new FakeRegistry();
  const long = (version: string) => `${version}-${"x".repeat(120)}`;
  const labels = version(long("1.2.3"));
  const digest = registry.publish("x:latest", {
    ...{ labels, also: [long("1.2.3")] },
  });
  registry.publish("x:latest", {
    ...{ labels: version(long("0.1.0")), also: [long("0.1.0")] },
  });
  const image = `x:latest@${digest}`;
  const start = () =>
    new NewerImages({
      ...{ folder, registry: registry.options },
      signIns: async () => new Map(),
      local: async () => undefined,
    });
  const images = start();
  await images.look([image]);
  expect(images.of(image)[0]!.names?.to).toBe(long("0.1.0"));
  expect(start().of(image)).toEqual(images.of(image));
});

test("what the project means counts, and not a beta with a higher number", async () => {
  const made = "2026-05-01";
  const at = (day: number, also?: string[]) => ({
    ...{ made: `2026-06-${10 + day}`, ...(also && { also }) },
  });
  const n8n = {
    "3.6.8": { made },
    ...{ "3.7.4": at(1), "3.7.5": at(2, ["latest"]), "3.8.0": at(3) },
    "3.8.1": at(4),
  };
  expect(await look("x", n8n)).toEqual([{ to: "3.7.5" }]);
  const emby = {
    "4.9.5.0": { made },
    "4.10.3.0": at(1, ["latest"]),
    ...Object.fromEntries(
      Array.from({ length: 27 }, (_, i) => [`4.11.0.${i + 1}`, at(2)]),
    ),
  };
  expect(await look("x", emby)).toEqual([{ to: "4.10.3.0" }]);
});

test("an answer that nobody can read costs its downloads once", async () => {
  const registry = new FakeRegistry();
  registry.publish("x:1.2.3");
  registry.publish("x:1.2.4", {
    labels: { long: "x".repeat(5 * 1024 * 1024) },
  });
  const images = new NewerImages({
    ...{ folder, registry: registry.options, everyMs: 0 },
    signIns: async () => new Map(),
    local: async () => ({ created: "2026-01-01T00:00:00Z" }),
  });
  const downloads = () =>
    registry.requests.filter(({ what }) => /^GET .*\/manifests\//.test(what))
      .length;
  for (let i = 0; i < 3; i++) await images.look(["x:1.2.3"]);
  expect(downloads()).toBe(2);
});

test("images with the same version only move on together", async () => {
  const registry = new FakeRegistry();
  const [server, learning] = ["team/server", "team/learning"];
  const images = new NewerImages({
    ...{ folder, registry: registry.options, everyMs: 0 },
    signIns: async () => new Map(),
    local: async () => undefined,
  });
  const own = [
    ...[`${server}:v3.3.6`, `${learning}:v3.3.6`],
    // Only by chance.
    ...["other/thing:v3.3.6", "wiki:v3.3.6", "cleaner:v3.3.6"],
  ];
  const steps = async () => {
    await images.look(own);
    return images.ofApp(own).map(({ to, step, why }) => [to, step, why]);
  };
  registry.publish(own[0]!);
  for (const other of own.slice(2)) registry.publish(other);
  registry.publish(`${server}:v3.3.7`);
  // Nobody could look at the other one.
  const waits = [`${server}:v3.3.7`, "unsure", reasons.together];
  expect(await steps()).toEqual([waits]);
  // It isn't out yet.
  registry.publish(own[1]!);
  expect(await steps()).toEqual([waits]);
  registry.publish(`${learning}:v3.3.7`);
  expect(await steps()).toEqual([
    [`${server}:v3.3.7`, undefined, undefined],
    [`${learning}:v3.3.7`, undefined, undefined],
  ]);
  registry.publish("wiki:v3.3.7");
  expect((await steps()).at(-1)).toEqual([
    "wiki:v3.3.7",
    ...[undefined, undefined],
  ]);
});

test("a new image under a version counts when it's later", async () => {
  const now = { made: "2026-05-01" };
  const rebuilt = (tag: string, next: Tag, others = {}) =>
    look("x", { [tag]: now, ...others }, { withDigest: true, next });
  const later = { made: "2026-06-01" };
  expect(await rebuilt("1.2.3", later)).toEqual([{ to: "1.2.3" }]);
  expect(await rebuilt("1.2.3", {})).toEqual([unsure("1.2.3", reasons.noDate)]);
  expect(await rebuilt("1.2.3", { made: "2026-04-01" })).toEqual([
    unsure("1.2.3", reasons.older),
  ]);
  // "1.28" only leads to another third number, and "16" to another second one.
  expect(await rebuilt("1.28", later, { "1.28.1": {} })).toEqual([
    { to: "1.28" },
  ]);
  expect(await rebuilt("16-alpine", later)).toEqual([{ to: "16-alpine" }]);
  const old = { "16-alpine": { made: "2025-10-01" } };
  expect(await look("x", old, { withDigest: true, next: later })).toEqual([
    unsure("16-alpine", "Released 8 months after yours."),
  ]);
});
