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
type Answer = Pick<NewerImage, "step" | "why"> & { to: string };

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
  return images.of(image).map(({ to, step, why }) => ({
    to: to.slice(name.length + 1).replace(/@.*/, ""),
    ...(step && { step }),
    ...(why && { why }),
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

test("a tag such as latest goes as far as the versions in its images say", async () => {
  const [made, later] = ["2026-05-01", "2026-06-01"];
  const moved = (from: string, to: string, tag = "latest", name = "x") =>
    look(
      name,
      { [tag]: { made, labels: version(from) } },
      { withDigest: true, next: { made: later, labels: version(to) } },
    );
  expect(await moved("1.2.3", "1.2.4")).toEqual([{ to: "latest" }]);
  expect(await moved("1.2.3", "1.3.0")).toEqual([{ to: "latest" }]);
  expect(await moved("1.2.3", "1.3.0", "stable-alpine")).toEqual([
    { to: "stable-alpine" },
  ]);
  // From Nextcloud 34 to 35, nobody may go unasked.
  expect(await moved("34.0.2", "35.0.1")).toEqual([
    { to: "latest", step: "major", why: "Goes from 34.0.2 to 35.0.1." },
  ]);
  expect(await moved("8.0.1", "8.4.0", "latest", "mysql")).toEqual([
    { to: "latest", step: "major", why: "Goes from 8.0.1 to 8.4.0." },
  ]);
  expect(await moved("0.4.1", "0.5.0")).toEqual([
    unsure("latest", `Goes from 0.4.1 to 0.5.0. ${reasons.early}`),
  ]);
  // A branch, about which the project says nothing.
  expect(await moved("1.2.3", "1.3.0", "main")).toEqual([
    unsure("main", reasons.notCurrent),
  ]);
  expect(await moved("1.2.4", "1.2.3")).toEqual([
    unsure("latest", "Goes from 1.2.4 to 1.2.3."),
  ]);
  expect(await moved("1.2.3", "1.2.3")).toEqual([
    unsure("latest", reasons.sameVersion("1.2.3")),
  ]);
});

test("a version that belongs to something else doesn't count", async () => {
  const labels = {
    ...version("24.04"),
    "org.opencontainers.image.ref.name": "ubuntu",
  };
  const [now, next] = [
    { made: "2026-05-01", labels },
    { made: "2026-06-01", labels: { ...labels, ...version("24.10") } },
  ];
  const options = { withDigest: true, next };
  expect(await look("team/app", { latest: now }, options)).toEqual([
    unsure("latest", reasons.noVersion),
  ]);
  expect(await look("team/app", { latest: {} }, options)).toEqual([
    unsure("latest", reasons.noVersion),
  ]);
  expect(readFacts({ labels }, "ubuntu").version).toBe("24.04");
  const odd = version("1.0\nprivileged: true");
  expect(readFacts({ labels: odd }, "x")).toEqual({});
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
