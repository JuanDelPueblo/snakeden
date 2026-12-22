import { expect, test } from "bun:test";
import {
  addDeclaration,
  cutDeclaration,
  declaredApps,
  secretProblem,
  waitingFor,
  writeDeclaration,
} from "./declaration.ts";

const block = writeDeclaration({
  name: "notes",
  server: "home",
  tags: ["home"],
  folder: "home/notes",
  fileName: "compose.yaml",
  source: { linked_repo: "apps" },
  secrets: { DB_PASSWORD: "NOTES_DB_PASSWORD" },
});

test("a declaration says everything that Komodo needs, and the names of the secrets", () => {
  expect(block).toBe(`[[stack]]
name = "notes"
description = "Installed by SnakeDen"
tags = ["home"]
[stack.config]
server = "home"
linked_repo = "apps"
run_directory = "home/notes"
auto_pull = false
environment = """
DB_PASSWORD='[[NOTES_DB_PASSWORD]]'
"""
`);
  const other = writeDeclaration({
    name: "notes",
    server: 'the "big" one',
    tags: [],
    folder: "notes",
    fileName: "docker-compose.yml",
    source: { git_https: false, repo: "me/homelab", branch: "main" },
    secrets: {},
  });
  expect(declaredApps(other)).toEqual([
    {
      name: "notes",
      description: "Installed by SnakeDen",
      config: {
        server: 'the "big" one',
        git_https: false,
        repo: "me/homelab",
        branch: "main",
        run_directory: "notes",
        file_paths: ["docker-compose.yml"],
        auto_pull: false,
      },
    },
  ] as object[] as ReturnType<typeof declaredApps>);
});

test("a password that Komodo would change is refused without repeating it", () => {
  for (const [value, text] of [
    ["it's-secret", "Leave out ', $ and \\."],
    ["se$cret", "Leave out ', $ and \\."],
    ["se\\cret", "Leave out ', $ and \\."],
    ["Tq8[[vR2", "Leave out [[ and ]]."],
    ["Tq8]]vR2", "Leave out [[ and ]]."],
    ["secret #1", "Leave out the space before #."],
    [" secret", "Leave out the spaces at the start and the end."],
    ["sec\tret", "Leave out line breaks and tabs."],
    ["x".repeat(10_001), "Use at most 10,000 characters."],
  ] as const) {
    expect(secretProblem(value)).toBe(text);
  }
  for (const value of ["aB3", 'my "long" one', "a#b", "ä/%{}", "a[b][c]"]) {
    expect(secretProblem(value)).toBeUndefined();
  }
});

const called =
  (name: string) =>
  (one: { name: string }): boolean =>
    one.name === name;

/** Everything that makes it hard to tell where an entry starts and ends. */
const hard = `# The apps of this house

[[server]]
name = "home" # not [[stack]]
[server.config]
address = "http://periphery"

# Films for everyone
[[stack]]
name = "films"
tags = [
  "home",
  ["[[stack]]"], # odd
]
[stack.config]
server = "home"
environment = """
PATTERN = ^\\d+[a-z]$
[[FILMS_KEY]]
[[stack]]
name = "not an entry"
"""
[[stack.config.config_files]]
path = "a.txt"

  # Photos
  [[ stack ]]
  name = 'photos'
  deploy = true
  after = ["films"]
  config.server = "home"
  config.file_contents = '''
[stack.config]
'''

# What runs at night
[[procedure]]
name = "night"\r
`;

test("an entry goes to the end, and every other byte stays", () => {
  for (const text of ["", "\n", hard, hard.trimEnd(), "# Nothing yet\n"]) {
    const next = addDeclaration(text, block)!;
    expect(next.startsWith(text)).toBe(true);
    expect(next.endsWith(block)).toBe(true);
    expect(declaredApps(next).map(({ name }) => name)).toEqual([
      ...declaredApps(text).map(({ name }) => name),
      "notes",
    ]);
    const back = cutDeclaration(next, called("notes"))!;
    expect(back.trimEnd()).toBe(text.trimEnd());
    expect(text.endsWith("\n") && text !== "\n" ? back : text).toBe(text);
  }
});

test("an entry isn't added where it would change something else", () => {
  // The new entry would belong to a list that is closed already.
  expect(addDeclaration('stack = [{ name = "films" }]\n', block)).toBe(
    undefined,
  );
  expect(addDeclaration("not toml at all [", block)).toBe(undefined);
  expect(addDeclaration('a = """\nopen', block)).toBe(undefined);
  expect(addDeclaration(block, block)).toBe(undefined);
});

test("an entry is cut out of any place, with the comments of its neighbours left", () => {
  const start = hard.indexOf('[[stack]]\nname = "films"');
  const photos = hard.indexOf("  # Photos");
  const night = hard.indexOf("# What runs at night");
  expect(cutDeclaration(hard, called("films"))).toBe(
    hard.slice(0, start) + hard.slice(photos),
  );
  expect(cutDeclaration(hard, called("photos"))).toBe(
    hard.slice(0, hard.indexOf("  [[ stack ]]")) + hard.slice(night),
  );
});

test("an entry isn't cut when nobody can prove that the rest stays the same", () => {
  expect(cutDeclaration(hard, called("night"))).toBe(undefined);
  expect(cutDeclaration(hard, called("not an entry"))).toBe(undefined);
  const inline = 'stack = [{ name = "films" }, { name = "photos" }]\n';
  expect(cutDeclaration(inline, called("films"))).toBe(undefined);
  const twice = block + block;
  expect(cutDeclaration(twice, called("notes"))).toBe(undefined);
  expect(cutDeclaration(`${block}broken = [`, called("notes"))).toBe(undefined);
});

test("an app that others wait for is found", () => {
  expect(waitingFor(hard, "films")).toEqual(["photos"]);
  expect(waitingFor(hard, "photos")).toEqual([]);
  expect(waitingFor("broken = [", "films")).toEqual([]);
});
