import { expect, test } from "bun:test";
import { join } from "node:path";
import { $ } from "bun";
import { createPlanner, findMissing, slowJobs } from "./what-to-test.ts";

const root = join(import.meta.dir, "..");
const files = (
  await $`git ls-files --cached --others --exclude-standard -z`.cwd(root).text()
)
  .split("\0")
  .filter((path) => path && Bun.file(join(root, path)).size > 0);
const planner = createPlanner(root, files);
const jobsFor = (...paths: string[]) =>
  planner.plan(paths.map((path) => ({ path, isGone: false }))).jobs;

test("pages, documents and other tests need none of the slow jobs", () => {
  expect(
    jobsFor(
      ...["README.md", "docs/debian.md", "e2e/apps.spec.ts"],
      ...["src/web/app.tsx", "src/web/styles.css", "src/web/busy.ts"],
      ...["src/features/apps/describe.ts", "src/agent/run.test.ts"],
      ...["LICENSE", "image/test/README.md"],
    ),
  ).toEqual([]);
});

test("a file runs the jobs that import, start or read it", () => {
  expect(jobsFor("src/agent/backups/restic.ts")).toContain("backups");
  expect(jobsFor("src/agent/backups/restic.ts")).not.toContain("vms");
  // Only a program that the test builds imports this one.
  expect(jobsFor("src/agent/machine/debian-trial.ts")).toEqual(
    expect.arrayContaining(["debian", "debian-disk", "debian-machine"]),
  );
  expect(jobsFor("src/agent/install.sh")).toContain("hosts");
  expect(jobsFor("agent/truenas.yaml")).toEqual(["hosts"]);
  expect(jobsFor("image/test/debian/preseed.cfg")).toEqual([
    "debian-disk",
    "debian-machine",
  ]);
  expect(jobsFor("installer/preseed.cfg")).toEqual(["debian-stick"]);
  // They're a part of the den.
  expect(jobsFor("templates/jellyfin/compose.yaml")).toContain("apps");
  expect(jobsFor("src/core/server.ts")).toContain("apps");
});

test("what all of them share runs everything", () => {
  for (const path of [
    ...["package.json", "bun.lock", "Dockerfile"],
    ...[".github/workflows/checks.yml", "scripts/what-to-test.ts"],
  ]) {
    expect(jobsFor("README.md", path)).toEqual([...slowJobs]);
  }
  // The stick brings a release of SnakeDen, and nothing from here.
  expect(jobsFor("src/agent/run.ts")).toEqual(
    slowJobs.filter((job) => job !== "debian-stick"),
  );
});

test("so does what nobody can match", () => {
  expect(jobsFor("something/new.conf")).toEqual([...slowJobs]);
  expect(jobsFor("src/agent/fixtures/read.ts")).toEqual([...slowJobs]);
  // Whatever has used it can't be found any more.
  const gone = { path: "src/web/busy.ts", isGone: true };
  expect(planner.plan([gone]).jobs).toEqual([...slowJobs]);
});

test("each test that a slow job names is found", async () => {
  const { jobs } = Bun.YAML.parse(
    await Bun.file(join(root, ".github/workflows/checks.yml")).text(),
  ) as { jobs: Record<string, { if?: string; needs?: string | string[] }> };
  for (const job of slowJobs) {
    const own = files.filter(
      (path) => path.endsWith(".test.ts") && planner.parts.get(job)!.has(path),
    );
    const named = JSON.stringify(jobs[job]).match(/[\w.-]+\.test\.ts/g) ?? [];
    for (const name of named) {
      expect(own.some((path) => path.endsWith(`/${name}`))).toBe(true);
    }
    expect(planner.parts.get(job)!.size).toBeGreaterThan(1);
    // Otherwise it would always run, or never.
    expect(jobs[job]!.if).toBe(
      `contains(fromJSON(needs.changes.outputs.jobs), '${job}')`,
    );
  }
  const { all, image, ...others } = jobs;
  expect([...all!.needs!].sort()).toEqual(Object.keys(others).sort());
  expect(image!.needs).toBe("all");
});

test("a job is only missing when the plan has it", () => {
  const results = { code: "success", apps: "success", vms: "skipped" };
  expect(findMissing(results, ["apps"])).toEqual([]);
  expect(findMissing(results, ["apps", "vms"])).toEqual(["vms: skipped"]);
  expect(findMissing({ ...results, code: "skipped" }, [])).toEqual([
    "code: skipped",
  ]);
  expect(findMissing({ apps: "cancelled", vms: "failure" }, [])).toEqual([
    ...["apps: cancelled", "vms: failure"],
  ]);
});
