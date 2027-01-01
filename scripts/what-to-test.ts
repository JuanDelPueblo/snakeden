import { existsSync, readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { $, YAML } from "bun";

// Decides in GitHub Actions which of the slow jobs in checks.yml a pull request needs.
//
//   bun scripts/what-to-test.ts plan      the jobs that something in the pull request can break
//   bun scripts/what-to-test.ts verdict   fails unless each of these jobs has passed
//
// A job depends on each file that its tests name, and on the files that those name, and so on: as an import, as
// a program that they start, or as a text that they read. This finds a few too many, which only costs time.
// Whatever is neither found there nor known to be harmless runs everything, and so does a push to main.

/** Each needs a disk, Docker or a VM. "Code" and "End to end" aren't here, because they always run. */
export const slowJobs = [
  ...[
    "apps",
    "hosts",
    "debian",
    "debian-disk",
    "debian-stick",
    "debian-machine",
  ],
  ...["settings", "vms", "backups"],
] as const;
export type SlowJob = (typeof slowJobs)[number];

const workflow = ".github/workflows/checks.yml";
/** They can change what any of the tests does. */
const shared =
  /^(package\.json|bun\.lock|bunfig\.toml|tsconfig.*\.json|Dockerfile|\.dockerignore|scripts\/what-to-test\.ts|\.github\/workflows\/checks\.yml)$/;
/** Pages and styles, which "End to end" looks at. */
const isPage = (path: string) =>
  /^src\/(web|features|demo)\/.*\.(tsx|css|html|svg|png|ico|woff2|webmanifest)$/.test(
    path,
  );
/** Nothing in the slow jobs reads them, unless one of its tests names them. */
const isHarmless = (path: string) =>
  isPage(path) ||
  /\.test\.tsx?$/.test(path) ||
  /^(docs|e2e|image\/test)\//.test(path) ||
  /^(\.github\/workflows\/.*|[^/]*\.md|LICENSE|renovate\.json|\.gitignore|\.gitleaksignore|playwright\.config\.ts|components\.json)$/.test(
    path,
  );
/** The programs of the browser, for what only they use. */
const pages = [
  ...["src/web/main.tsx", "src/web/service-worker.ts", "src/demo/main.tsx"],
  "scripts/build-demo.ts",
];

/** A comment can name any file. Only one at the start of a line goes, because "/*" is also in many texts. */
const withoutComments = (text: string) =>
  text.replace(/^\s*(\/\*[^]*?\*\/|(\/\/|#).*$)/gm, "");

/** One file that has changed. Only what is still there can be found in others. */
export type Change = { path: string; isGone: boolean };

export function createPlanner(
  root: string,
  files: string[],
  read = (path: string) => readFileSync(join(root, path), "utf8"),
) {
  const known = new Set(files);
  /** The files that a text names, seen from its own folder or from the top. */
  const namedIn = (text: string, folder: string): string[] =>
    [...text.matchAll(/[\w@./-]+\.[a-z][a-z0-9]+/g)].flatMap(([word]) =>
      [join(folder, word), word.replace(/^@\//, "src/")]
        .map(normalize)
        .filter((path) => known.has(path)),
    );
  const texts = new Map<string, string[]>();
  function next(path: string): string[] {
    let found = texts.get(path);
    if (!found) {
      found = /\.(ts|tsx|sh|html|yaml|toml|json)$/.test(path)
        ? namedIn(withoutComments(read(path)), dirname(path))
        : [];
      texts.set(path, found);
    }
    return found;
  }
  function reach(from: string[], withPages: boolean): Set<string> {
    const seen = new Set<string>();
    const open = [...from];
    for (let path = open.pop(); path !== undefined; path = open.pop()) {
      if (seen.has(path) || (!withPages && isPage(path))) continue;
      // Documents are named in comments, and shared files count anyway.
      if (/\.md$/.test(path) || shared.test(path)) continue;
      seen.add(path);
      open.push(...next(path));
    }
    return seen;
  }

  const { jobs } = YAML.parse(read(workflow)) as {
    jobs: Record<string, unknown>;
  };
  /** `bun test` takes a part of a path as the name of a test. */
  function testsOf(job: string): string[] {
    const text = JSON.stringify(jobs[job]);
    const folder = /cd (src\/[\w/-]+)/.exec(text)?.[1] ?? ".";
    const words = text.match(/src\/[\w./-]+/g) ?? [];
    return [
      ...namedIn(text, folder),
      ...files.filter(
        (path) =>
          path.endsWith(".test.ts") &&
          words.some((word) => word !== folder && path.startsWith(word)),
      ),
    ];
  }
  const parts = new Map(
    slowJobs.map((job) => {
      // The disk is only for the job after it.
      const from =
        job === "debian-disk"
          ? [...testsOf(job), ...testsOf("debian-machine")]
          : testsOf(job);
      return [job, reach(from, false)];
    }),
  );
  let web: Set<string> | undefined;

  return {
    /** What a job depends on. */
    parts,
    plan(changes: Change[]): { jobs: SlowJob[]; why: string } {
      const all = (why: string) => ({ jobs: [...slowJobs], why });
      const found = new Set<SlowJob>();
      for (const { path, isGone } of changes) {
        if (shared.test(path)) return all(`${path} can change any test.`);
        const users = slowJobs.filter((job) => parts.get(job)!.has(path));
        users.forEach((job) => found.add(job));
        if (users.length > 0 || isHarmless(path)) continue;
        web ??= reach(pages, true);
        if (isGone || !web.has(path)) {
          return all(`Nobody knows which tests need ${path}.`);
        }
      }
      return {
        jobs: slowJobs.filter((job) => found.has(job)),
        why: "Only jobs that test something in this pull request run.",
      };
    },
  };
}

/** What is wrong with the results of the jobs. A job may only be skipped when the plan says so. */
export function findMissing(
  results: Record<string, string>,
  planned: string[],
): string[] {
  return Object.entries(results)
    .filter(
      ([job, result]) =>
        result !== "success" &&
        !(
          result === "skipped" &&
          slowJobs.includes(job as SlowJob) &&
          !planned.includes(job)
        ),
    )
    .map(([job, result]) => `${job}: ${result}`);
}

async function tell(text: string): Promise<void> {
  console.log(text);
  const { GITHUB_STEP_SUMMARY: place } = process.env;
  if (place) await $`echo ${text} >> ${place}`;
}

/** The files of a pull request. GitHub tests it as a merge, whose first parent is the branch it goes to. */
async function readChanges(): Promise<Change[] | undefined> {
  if (process.env.GITHUB_EVENT_NAME !== "pull_request") return undefined;
  const parents = (await $`git rev-list --parents -n 1 HEAD`.text()).trim();
  if (parents.split(" ").length !== 3) return undefined;
  const out =
    await $`git diff --name-status --no-renames -z HEAD^1 HEAD`.text();
  const words = out.split("\0").slice(0, -1);
  return Array.from({ length: words.length / 2 }, (_, index) => ({
    isGone: words[index * 2] === "D",
    path: words[index * 2 + 1]!,
  }));
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..");
  process.chdir(root);
  if (process.argv[2] === "plan") {
    const files = (await $`git ls-files -z`.text()).split("\0").filter(Boolean);
    const planner = createPlanner(
      root,
      files.filter((path) => existsSync(path)),
    );
    const changes = await readChanges();
    const { jobs, why } = changes
      ? planner.plan(changes)
      : { jobs: slowJobs, why: "Everything runs." };
    await tell(`${why}\n\nSlow jobs: ${jobs.join(", ") || "none"}`);
    const { GITHUB_OUTPUT: place } = process.env;
    if (place) await $`echo ${`jobs=${JSON.stringify(jobs)}`} >> ${place}`;
  } else if (process.argv[2] === "verdict") {
    const { NEEDS = "", PLAN = "" } = process.env;
    const needs = JSON.parse(NEEDS) as Record<string, { result: string }>;
    const results = Object.fromEntries(
      Object.entries(needs).map(([job, { result }]) => [job, result]),
    );
    const planned = JSON.parse(PLAN) as string[];
    const missing = findMissing(results, planned);
    if (missing.length > 0) {
      await tell(`Not everything has passed:\n\n${missing.join("\n")}`);
      process.exit(1);
    }
    const left = slowJobs.filter((job) => !planned.includes(job));
    await tell(
      left.length > 0
        ? `Everything has passed. Not needed here: ${left.join(", ")}`
        : "Everything has passed.",
    );
  } else {
    throw new Error("Say plan or verdict.");
  }
}
