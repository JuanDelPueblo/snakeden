import { expect, test } from "bun:test";
import type { Types } from "komodo_client";
import { contentId } from "../../core/content-id.ts";
import { composeFiles, findUndeployed } from "./files.ts";

const repo = { name: "Example/homelab" };
const stack = { repo: "example/homelab", branch: "main" };
const config = { run_directory: "films", file_paths: ["compose.yaml"] };
const compose = (version: string, more = "") =>
  `services:\n  films:\n    image: films:${version}\n${more}`;

function find(
  deployed: Record<string, string> | undefined,
  inGit: Record<string, string>,
  more: Partial<Types.StackInfo> = {},
) {
  const list = (files: Record<string, string>) =>
    Object.entries(files).map(([path, contents]) => ({ path, contents }));
  return findUndeployed(repo, stack, config, {
    deployed_contents: deployed && list(deployed),
    remote_contents: list(inGit),
    ...more,
  });
}

test("what Git has and an app doesn't run is found in all of its files", () => {
  const found = find(
    { "compose.yaml": compose("1.0"), "films.env": "A=1\n" },
    {
      "compose.yaml": compose("1.0", "    privileged: true\n"),
      "films.env": "A=1\n",
    },
  );
  expect(found).toEqual({
    id: expect.any(String),
    files: [
      {
        path: "films/compose.yaml",
        url: "https://github.com/Example/homelab/blob/main/films/compose.yaml",
        diff: "@@ -1,3 +1,4 @@\n services:\n   films:\n     image: films:1.0\n+    privileged: true",
      },
    ],
    contents: {
      "example/homelab@main:films/compose.yaml": contentId(
        compose("1.0", "    privileged: true\n"),
      ),
    },
  });
  const other = find(
    { "compose.yaml": compose("1.0"), "films.env": "A=1\n" },
    { "compose.yaml": compose("1.0"), "films.env": "A=2\n" },
  );
  expect(other?.files.map(({ path }) => path)).toEqual(["films/films.env"]);
  expect(other?.id).not.toBe(found?.id);
  // Only here is it possible that nothing but a version waits.
  expect(other?.images).toBeUndefined();
  expect(
    find({ "compose.yaml": compose("1.0") }, { "compose.yaml": compose("1.1") })
      ?.images,
  ).toEqual({ films: "films:1.1" });
});

test("a file outside the repository isn't taken for one inside", () => {
  const info = {
    ...stack,
    git_provider: "github.com",
    files_on_host: false,
    file_contents: false,
  };
  const find = (...file_paths: string[]) =>
    composeFiles(repo, info, { ...config, file_paths }, undefined);
  expect(find("../shared/compose.yaml")).toEqual([
    "example/homelab@main:shared/compose.yaml",
  ]);
  expect(find("compose.yaml", "../../shared/compose.yaml")).toEqual([
    "example/homelab@main:films/compose.yaml",
  ]);
});

test("nothing is said while Komodo doesn't know both sides", () => {
  const now = { "compose.yaml": compose("1.1") };
  expect(find(now, now)).toBeUndefined();
  expect(find(undefined, now)).toBeUndefined();
  expect(find({}, now)).toBeUndefined();
  // The app was started with other files, so this one has nothing to be compared with.
  expect(find({ "old.yaml": "" }, now)).toBeUndefined();
  const problem = { path: "", contents: "Failed to clone" };
  expect(
    find({ "compose.yaml": compose("1.0") }, now, { remote_errors: [problem] }),
  ).toBeUndefined();
});

test("a difference that is too long to read has only its address", () => {
  const long = (letter: string) => `${letter}\n`.repeat(20_000);
  const found = find({ "a.txt": long("a") }, { "a.txt": long("b") });
  expect(found?.files).toEqual([
    { path: "films/a.txt", url: expect.stringContaining("/films/a.txt") },
  ]);
});
